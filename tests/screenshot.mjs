#!/usr/bin/env node
// Seeds a demo tenant against a running `wrangler dev` (see tests/dev-restart.sh), starts the mock LLM, and captures
//   docs/admin.png   admin panel, Conversations page with a transcript open
//   docs/widget.png  widget opened on public/demo.html with a streamed, cited answer
// Needs Playwright + Chromium. By default it is resolved from /tmp/pw (npm i playwright && npx playwright install chromium);
// override with PLAYWRIGHT_DIR.
//   sh tests/dev-restart.sh && node tests/screenshot.mjs
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { startMock } from './mock-server.mjs';

const require = createRequire(path.join(process.env.PLAYWRIGHT_DIR || '/tmp/pw', 'package.json'));
const { chromium } = require('playwright');

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const ADMIN = process.env.ADMIN_TOKEN || 'local-admin-token';
const MOCK_PORT = Number(process.env.MOCK_PORT || 8799);
const M = `http://127.0.0.1:${MOCK_PORT}`;
const T = 'acme-gadgets';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'docs');
mkdirSync(OUT, { recursive: true });

async function admin(method, p, body) {
	const headers = { authorization: `Bearer ${ADMIN}` };
	let payload = body;
	if (body !== undefined && !(body instanceof FormData)) {
		headers['content-type'] = 'application/json';
		payload = JSON.stringify(body);
	}
	const r = await fetch(`${BASE}/admin/api${p}`, { method, headers, body: payload });
	const data = (r.headers.get('content-type') || '').includes('json') ? await r.json() : await r.text();
	if (!r.ok && !(method === 'DELETE' && r.status === 404)) throw new Error(`${method} ${p} -> ${r.status} ${JSON.stringify(data)}`);
	return data;
}
async function v1(p, token, body) {
	const r = await fetch(`${BASE}${p}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
	if (!r.ok) throw new Error(`POST ${p} -> ${r.status} ${await r.text()}`);
	return r.json();
}

const DOCS = [
	['Returns policy', '# Returns & refunds\n\nAcme accepts returns within 30 days of delivery. Items must be unused and in the original packaging.\n\nRefunds are issued to the original payment method within 7 business days after the warehouse receives the item.', 'https://help.acme.test/returns'],
	['Warranty', '# Warranty\n\nAll Acme gadgets include a two-year limited warranty covering manufacturing defects. Accidental damage is not covered.', 'https://help.acme.test/warranty'],
	['Shipping', '# Shipping\n\nOrders over $50 ship free within the continental US. Standard shipping takes 3-5 business days; express takes 1-2 business days.', 'https://help.acme.test/shipping'],
	['Hub X2 setup guide', '# Hub X2 setup\n\nThe Acme Hub X2 supports Matter and Thread. Plug it in, open the Acme app, and scan the QR code on the bottom. Setup takes about five minutes.', 'https://help.acme.test/hub-x2'],
];

console.log(`Seeding tenant ${T} on ${BASE}`);
const mock = await startMock(MOCK_PORT);
let browser;
try {
	await admin('DELETE', `/tenants/${T}`);
	const created = await admin('POST', `/tenants`, {
		id: T,
		name: 'Acme Gadgets',
		settings: {
			knowledge_base: { chunk_size: 400, chunk_overlap: 80, similarity_threshold: 0.3, max_context_documents: 3, max_documents: 5 },
			widget: { title: 'Acme Support', welcome_message: 'Hi! Ask me about orders, returns or your Acme devices.', primary_color: '#4f46e5', theme: 'auto', position: 'bottom-right' },
		},
	});
	const SECRET = created.keys.secret;
	const WIDGET = created.keys.widget;
	await admin('POST', `/tenants/${T}/models`, { type: 'chat', name: 'mock-main', endpoint: `${M}/llm/v1`, api_key: '${MOCK_LLM_KEY}', model: 'mock-gpt' });
	await admin('POST', `/tenants/${T}/models`, { type: 'embedding', name: 'mock-embed', endpoint: `${M}/llm/v1`, api_key: 'x', model: 'mock-embed-small', dimensions: 64 });
	for (const [title, content, source] of DOCS) await v1('/v1/documents', SECRET, { title, content, content_type: 'text/markdown', source });
	const questions = ['How long is the warranty on Acme gadgets?', 'Do you ship for free over $50?', 'How do I set up the Hub X2 with Matter?'];
	let firstThread;
	for (const q of questions) {
		const r = await v1('/v1/chat/completions', SECRET, { messages: [{ role: 'user', content: q }], user: 'customer@example.com' });
		firstThread ??= r.thread_id;
	}
	await v1('/v1/chat/completions', SECRET, { thread_id: firstThread, messages: [{ role: 'user', content: 'Does the warranty cover accidental damage?' }] });

	browser = await chromium.launch();
	// ---- admin
	const ctx = await browser.newContext({ viewport: { width: 1360, height: 820 }, deviceScaleFactor: 1, colorScheme: 'light', timezoneId: 'America/Los_Angeles' });
	await ctx.addInitScript(([tok, t]) => {
		localStorage.setItem('sa.admin.token', tok);
		localStorage.setItem('sa.admin.tenant', t);
		localStorage.setItem('sa.admin.lang', 'en');
		localStorage.setItem('sa.admin.theme', 'light');
	}, [ADMIN, T]);
	const page = await ctx.newPage();
	const errors = [];
	page.on('pageerror', (e) => errors.push(e.message));
	await page.goto(`${BASE}/admin/#/conversations/${firstThread}`);
	await page.waitForLoadState('networkidle');
	await page.getByText('accidental damage', { exact: false }).first().waitFor({ timeout: 10000 }).catch(() => console.warn('  (transcript text not found)'));
	await page.waitForTimeout(400);
	await page.screenshot({ path: path.join(OUT, 'admin.png') });
	console.log('  wrote docs/admin.png');

	// ---- widget
	const wctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, colorScheme: 'light' });
	const w = await wctx.newPage();
	w.on('pageerror', (e) => errors.push(e.message));
	await w.goto(`${BASE}/demo.html?key=${WIDGET}&tenant=${T}&open=1`);
	const ta = w.locator('textarea');
	await ta.waitFor({ timeout: 10000 });
	await w.getByRole('button', { name: 'Allow' }).click({ timeout: 3000 }).catch(() => {});
	await ta.fill('How many days do I have to return an unused item?');
	await ta.press('Enter');
	await w.getByText('30 days', { exact: false }).first().waitFor({ timeout: 15000 });
	await w.waitForTimeout(1200);
	await w.screenshot({ path: path.join(OUT, 'widget.png') });
	console.log('  wrote docs/widget.png');
	if (errors.length) console.warn('page errors:', errors);
} finally {
	await browser?.close();
	await mock.close?.();
}
