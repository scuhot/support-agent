#!/usr/bin/env node
// End-to-end smoke test against `wrangler dev` (local D1 + R2, in-D1 vector store, ENABLE_TEST_ROUTES=true)
// with mock upstreams (OpenAI-compatible LLM + embeddings, a failing model, a custom NDJSON API, Slack).
//   sh tests/dev-restart.sh && node tests/smoke.mjs
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { gzipSync } from 'node:zlib';
import { startMock } from './mock-server.mjs';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const ADMIN = process.env.ADMIN_TOKEN || 'local-admin-token';
const MOCK_PORT = Number(process.env.MOCK_PORT || 8799);
const M = `http://127.0.0.1:${MOCK_PORT}`;
const T = 'acme-corp';
let passed = 0;
const ok = (name) => (passed++, console.log('  ✓', name));
const section = (s) => console.log(`\n${s}`);

async function call(method, path, { token, body, headers = {}, raw } = {}) {
	const h = { ...headers };
	if (token) h.authorization = `Bearer ${token}`;
	let payload = body;
	if (body !== undefined && typeof body !== 'string' && !(body instanceof Uint8Array) && !(body instanceof FormData)) {
		h['content-type'] = 'application/json';
		payload = JSON.stringify(body);
	}
	const r = await fetch(BASE + path, { method, headers: h, body: payload });
	if (raw) return r;
	const ct = r.headers.get('content-type') || '';
	const data = ct.includes('json') ? await r.json() : await r.text();
	if (!r.ok) {
		const e = new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(data)}`);
		Object.assign(e, { status: r.status, data });
		throw e;
	}
	return { data, headers: r.headers, status: r.status };
}
const admin = (m, p, body, o = {}) => call(m, `/admin/api${p}`, { token: ADMIN, body, ...o }).then((r) => r.data);
const expectStatus = async (status, p) => {
	try {
		await p;
	} catch (e) {
		assert.equal(e.status, status, e.message);
		return e;
	}
	assert.fail(`expected HTTP ${status}`);
};
const mockLog = async () => (await fetch(`${M}/__mock/log`)).json();
async function sse(path, token, body) {
	const r = await fetch(BASE + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
	assert.equal(r.status, 200, await r.clone().text());
	assert.match(r.headers.get('content-type'), /text\/event-stream/);
	const text = await r.text();
	const events = text
		.split('\n\n')
		.map((b) => b.replace(/^data: /, '').trim())
		.filter(Boolean);
	assert.equal(events.at(-1), '[DONE]');
	const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
	return { chunks, content: chunks.map((c) => c.choices?.[0]?.delta?.content ?? '').join(''), headers: r.headers };
}
function makePdf(content) {
	const stream = deflateSync(Buffer.from(content, 'latin1'));
	return Buffer.concat([Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n4 0 obj\n<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`), stream, Buffer.from('\nendstream\nendobj\n%%EOF\n')]);
}
function slackSign(secret, body, ts = Math.floor(Date.now() / 1000)) {
	return { 'x-slack-request-timestamp': String(ts), 'x-slack-signature': 'v0=' + crypto.createHmac('sha256', secret).update(`v0:${ts}:${body}`).digest('hex'), 'content-type': 'application/json' };
}

console.log(`Support Agent smoke test against ${BASE} (mocks on ${M})`);
const mock = await startMock(MOCK_PORT);
try {
	// ------------------------------------------------------------------
	section('Static assets & health');
	assert.equal((await call('GET', '/health')).data.ok, true);
	const v1 = await call('GET', '/widget/v1.js');
	assert.match(v1.headers.get('content-type'), /javascript/);
	const panel = await call('GET', '/widget/v1-panel.js');
	const gz = gzipSync(Buffer.from(v1.data)).length + gzipSync(Buffer.from(panel.data)).length;
	assert.ok(gz < 50 * 1024, `widget gzip ${gz}`);
	ok(`widget served at /widget/v1.js + lazy /widget/v1-panel.js (${gz} B gzipped total, CORS ${v1.headers.get('access-control-allow-origin')})`);
	assert.match((await call('GET', '/admin/')).data, /<div id="root">/);
	assert.match((await call('GET', '/demo.html')).data, /widget\/v1\.js/);
	ok('admin panel (/admin/) and demo page served as static assets');

	// ------------------------------------------------------------------
	section('Admin auth, tenant, keys');
	await expectStatus(401, admin('GET', '/me', undefined, { token: 'wrong' }));
	assert.equal((await admin('GET', '/me')).via, 'token');
	ok('admin API rejects bad token, accepts ADMIN_TOKEN');
	const created = await admin('POST', '/tenants', { id: T, name: 'Acme Corp', settings: { knowledge_base: { chunk_size: 400, chunk_overlap: 80, similarity_threshold: 0.3, max_context_documents: 3, max_documents: 5 } } });
	const SECRET = created.keys.secret;
	const WIDGET = created.keys.widget;
	assert.match(SECRET, /^sa_sk_/);
	assert.match(WIDGET, /^sa_pk_/);
	await expectStatus(409, admin('POST', '/tenants', { id: T }));
	ok('tenant created with a secret key and a widget (publishable) key; duplicate rejected');
	const keys = await admin('GET', `/tenants/${T}/keys`);
	assert.ok(keys.data.every((k) => !('key_hash' in k) && k.prefix.length <= 10));
	ok('API keys listed by prefix only (stored as SHA-256 hashes)');

	// ------------------------------------------------------------------
	section('Models (neutral provider layer, fallback chain)');
	await admin('POST', `/tenants/${T}/models`, { type: 'chat', name: 'cheap-but-down', endpoint: `${M}/bad/v1`, api_key: 'k-bad', model: 'tiny' });
	const main = await admin('POST', `/tenants/${T}/models`, { type: 'chat', name: 'mock-main', endpoint: `${M}/llm/v1`, api_key: '${MOCK_LLM_KEY}', model: 'mock-gpt' });
	const emb = await admin('POST', `/tenants/${T}/models`, { type: 'embedding', name: 'mock-embed', endpoint: `${M}/llm/v1`, api_key: 'x', model: 'mock-embed-small', dimensions: 64, params: { batch_size: 8 } });
	const models = (await admin('GET', `/tenants/${T}/models`)).data;
	assert.deepEqual(models.filter((m) => m.type === 'chat').map((m) => m.name), ['cheap-but-down', 'mock-main']);
	assert.equal(models.find((m) => m.name === 'mock-main').api_key, '${MOCK_LLM_KEY}');
	assert.equal(models.find((m) => m.name === 'cheap-but-down').api_key, '********');
	ok('chat + embedding providers created; keys masked (encrypted) or shown as ${ENV} refs');
	const tchat = await admin('POST', `/tenants/${T}/models/${main.id}/test`);
	assert.equal(tchat.ok, true, JSON.stringify(tchat));
	assert.equal(tchat.reply, 'OK');
	const temb = await admin('POST', `/tenants/${T}/models/${emb.id}/test`);
	assert.equal(temb.dimensions, 64);
	let log = await mockLog();
	assert.equal(log.chat.at(-1).auth, 'Bearer mock-key-123');
	assert.equal(log.chat.at(-1).stream, true);
	ok('test buttons: chat streams (stream:true) with ${MOCK_LLM_KEY} resolved from Worker secrets; embedding returns 64 dims');
	const custom = await admin('POST', `/tenants/${T}/models/test`, {
		type: 'chat',
		name: 'odd-api',
		endpoint: `${M}/custom/generate`,
		api_key: 'custom-key',
		model: 'odd-1',
		format: 'custom',
		schema: { request_template: { prompt: '{{prompt}}', instructions: '{{system}}', model: '{{model}}' }, headers: { 'x-api-key': '{{api_key}}' }, stream_path: 'token.text', response_path: 'token.text' },
	});
	assert.equal(custom.ok, true, JSON.stringify(custom));
	assert.equal(custom.reply, 'OK');
	assert.equal((await mockLog()).custom.at(-1).key, 'custom-key');
	ok('custom request/response schema (JSON template + JSON path, NDJSON stream) works via draft test');

	// ------------------------------------------------------------------
	section('Knowledge base');
	await expectStatus(403, call('POST', '/v1/documents', { token: WIDGET, body: { title: 'x', content: 'y' } }));
	ok('widget key cannot write documents (scope)');
	const RETURNS =
		'# Returns & refunds\n\nAcme accepts returns within 30 days of delivery. Items must be unused and in the original packaging.\n\nRefunds are issued to the original payment method within 7 business days after the warehouse receives the item.\n\nShipping costs for returns are free for defective products.';
	const d1 = await call('POST', '/v1/documents', { token: SECRET, body: { title: 'Returns policy', content: RETURNS, content_type: 'text/markdown', source: 'https://help.acme.test/returns' } });
	assert.equal(d1.status, 201);
	assert.equal(d1.data.document.status, 'ready', JSON.stringify(d1.data));
	assert.equal(d1.data.pending, 0);
	const DOC = d1.data.document.id;
	ok(`markdown uploaded via POST /v1/documents, chunked + batch-embedded inline (${d1.data.indexed} chunks)`);
	const fd = new FormData();
	fd.append('file', new Blob(['<html><head><title>Warranty</title></head><body><h1>Warranty</h1><p>All Acme gadgets include a two-year limited warranty covering manufacturing defects.</p><script>x()</script></body></html>'], { type: 'text/html' }), 'warranty.html');
	const d2 = await admin('POST', `/tenants/${T}/documents`, fd);
	assert.equal(d2.document.title, 'Warranty');
	const pdf = makePdf('BT /F1 12 Tf 72 712 Td (Acme Hub X2 supports Matter and Thread. Setup takes five minutes.) Tj ET');
	const d3 = await call('POST', '/v1/documents?title=Hub%20X2%20manual', { token: SECRET, body: new Uint8Array(pdf), headers: { 'content-type': 'application/pdf' } });
	assert.equal(d3.data.document.content_type, 'application/pdf');
	const pdfDoc = await admin('GET', `/tenants/${T}/documents/${d3.data.document.id}`);
	assert.match(pdfDoc.text, /supports Matter and Thread/);
	ok('HTML (multipart, admin) and PDF (raw body, text layer extracted) uploads indexed');
	const list = await call('GET', '/v1/documents', { token: SECRET });
	assert.equal(list.data.total, 3);
	const hits = await call('POST', '/v1/search', { token: SECRET, body: { query: 'how many days to return an unused item' } });
	assert.equal(hits.data.data[0].title, 'Returns policy');
	assert.ok(hits.data.data[0].score >= 0.3);
	ok(`semantic search ranks the right doc (score ${hits.data.data[0].score}, threshold 0.3, in-D1 vector fallback)`);

	// ------------------------------------------------------------------
	section('Chat completions with RAG');
	await call('POST', '/__test/cron', {});
	await fetch(`${M}/__mock/reset`);
	const q = 'How many days do I have to return an unused item?';
	const c1 = await call('POST', '/v1/chat/completions', { token: SECRET, body: { tenant_id: T, messages: [{ role: 'user', content: q }] } });
	const ans = c1.data.choices[0].message.content;
	assert.match(ans, /\[1\]/);
	assert.match(ans, /30 days/);
	assert.equal(c1.data.citations[0].title, 'Returns policy');
	assert.equal(c1.data.model, 'mock-main');
	assert.ok(c1.data.thread_id);
	assert.equal(c1.headers.get('x-sa-cache'), 'MISS');
	log = await mockLog();
	assert.equal(log.bad.length, 1, 'cheap model tried first');
	assert.equal(log.chat.length, 1, 'then fell back to mock-main');
	assert.equal(log.chat[0].stream, true, 'non-stream client request still streams from the provider');
	ok('non-stream answer cites the doc [1]; cheap model failed -> fell back to next model; provider call was streamed');
	await expectStatus(403, call('POST', '/v1/chat/completions', { token: SECRET, body: { tenant_id: 'other', messages: [{ role: 'user', content: 'x' }] } }));
	ok('tenant_id must match the API key tenant');

	const c2 = await call('POST', '/v1/chat/completions', { token: SECRET, body: { messages: [{ role: 'user', content: q }] } });
	assert.equal(c2.headers.get('x-sa-cache'), 'HIT');
	assert.equal(c2.data.choices[0].message.content, ans);
	assert.equal((await mockLog()).chat.length, 1, 'no new LLM call');
	ok('repeated query served from the response cache (Cache API), no provider call');

	const s1 = await sse('/v1/chat/completions', WIDGET, { messages: [{ role: 'user', content: 'Is there a warranty on Acme gadgets?' }], stream: true });
	assert.ok(s1.chunks[0].thread_id);
	assert.equal(s1.chunks[0].citations[0].title, 'Warranty');
	assert.match(s1.content, /two-year limited warranty/);
	assert.ok(s1.chunks.length > 4, 'multiple delta chunks');
	assert.equal(s1.chunks.at(-1).choices[0].finish_reason, 'stop');
	const TH = s1.chunks[0].thread_id;
	ok(`stream=true returns OpenAI-style SSE (${s1.chunks.length} chunks), first chunk carries thread_id + citations`);
	const s2 = await sse('/v1/chat/completions', WIDGET, { messages: [{ role: 'user', content: 'Does the warranty cover defects?' }], stream: true, thread_id: TH });
	assert.match(s2.content, /turns in context: 3/);
	ok('multi-turn memory: second turn on the thread sends prior turns to the model');
	const th = await call('GET', `/v1/threads/${TH}`, { token: WIDGET });
	assert.deepEqual(th.data.messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
	assert.equal(th.data.channel, 'web');
	assert.equal(typeof th.data.messages[0].sentiment, 'number');
	ok('GET /v1/threads/{id}: conversation persisted (channel web) with per-message sentiment');
	const nt = await call('POST', '/v1/threads', { token: SECRET, body: { channel: 'api', user_ref: 'cust-42', metadata: { plan: 'pro' } } });
	assert.equal(nt.status, 201);
	assert.equal(nt.data.user_ref, 'cust-42');
	ok('POST /v1/threads creates a thread');
	const e = await call('POST', '/v1/embeddings', { token: SECRET, body: { input: ['hello', 'world'] } });
	assert.equal(e.data.data.length, 2);
	assert.equal(e.data.data[1].embedding.length, 64);
	ok('POST /v1/embeddings returns OpenAI-shaped vectors from the tenant embedding model');
	const cfg = await call('GET', `/config/${T}`);
	assert.equal(cfg.data.widget.primary_color, '#3b82f6');
	assert.equal(cfg.headers.get('access-control-allow-origin'), '*');
	assert.ok(!JSON.stringify(cfg.data).includes('sa_'));
	ok('GET /config/{tenant} exposes widget settings only (CORS *)');

	// ------------------------------------------------------------------
	section('Handoff & Slack');
	await admin('PATCH', `/tenants/${T}`, { settings: { slack: { mode: 'bot', channel: 'C123SUPPORT', answer_mentions: true } }, secrets: { slack_bot_token: 'xoxb-mock', slack_signing_secret: 'slack-signing-secret' } });
	const ten = await admin('GET', `/tenants/${T}`);
	assert.equal(ten.secrets.slack_bot_token, '********');
	ok('Slack bot configured; tokens stored encrypted and masked');
	const ho = await call('POST', '/v1/handoff', { token: WIDGET, body: { thread_id: TH, reason: 'customer asked for a human' } });
	assert.equal(ho.data.status, 'handoff');
	assert.equal(ho.data.slack, 'posted');
	log = await mockLog();
	const root = log.slack.at(-1);
	assert.equal(root.channel, 'C123SUPPORT');
	assert.equal(root.auth, 'Bearer xoxb-mock');
	assert.match(root.text, /Handoff requested/);
	assert.match(root.text, /warranty/i);
	ok('POST /v1/handoff marks the thread and posts a transcript summary to Slack (chat.postMessage)');
	const chatCalls = log.chat.length;
	const silent = await sse('/v1/chat/completions', WIDGET, { messages: [{ role: 'user', content: 'Hello, is a person there?' }], stream: true, thread_id: TH });
	assert.equal(silent.chunks[0].handoff, true);
	assert.equal(silent.content, '');
	log = await mockLog();
	assert.equal(log.chat.length, chatCalls, 'bot stays silent');
	assert.equal(log.slack.at(-1).thread_ts, root.ts);
	assert.match(log.slack.at(-1).text, /Hello, is a person there/);
	ok('after handoff the bot stops replying; customer messages are relayed into the Slack thread');
	const challenge = JSON.stringify({ type: 'url_verification', challenge: 'abc123' });
	assert.equal((await call('POST', `/slack/events/${T}`, { body: challenge, headers: slackSign('slack-signing-secret', challenge) })).data.challenge, 'abc123');
	await expectStatus(401, call('POST', `/slack/events/${T}`, { body: challenge, headers: slackSign('wrong-secret', challenge) }));
	ok('Slack Events endpoint: url_verification + signature check (bad signature -> 401)');
	const before = (await call('GET', `/v1/threads/${TH}/messages`, { token: WIDGET })).data.data;
	const lastId = before.at(-1).id;
	const ev = JSON.stringify({ type: 'event_callback', event: { type: 'message', user: 'U_AGENT', text: 'Hi! I am Dana from support. Your warranty covers this, I will send a replacement.', ts: '1700009999.0001', thread_ts: root.ts, channel: 'C123SUPPORT' } });
	await call('POST', `/slack/events/${T}`, { body: ev, headers: slackSign('slack-signing-secret', ev) });
	await call('POST', `/slack/events/${T}`, { body: ev, headers: slackSign('slack-signing-secret', ev) }); // duplicate delivery
	const polled = (await call('GET', `/v1/threads/${TH}/messages?after=${lastId}`, { token: WIDGET })).data;
	assert.equal(polled.status, 'handoff');
	assert.equal(polled.data.length, 1);
	assert.equal(polled.data[0].role, 'agent');
	assert.match(polled.data[0].content, /Dana from support/);
	ok("agent's Slack thread reply reaches the widget user (polling ?after=), de-duplicated");
	await admin('POST', `/tenants/${T}/threads/${TH}/reply`, { content: 'Replacement shipped today.' });
	log = await mockLog();
	assert.match(log.slack.at(-1).text, /Replacement shipped today/);
	const full = await admin('GET', `/tenants/${T}/threads/${TH}`);
	assert.equal(full.messages.at(-1).role, 'agent');
	ok('admin "reply as agent" stores the reply and mirrors it to the Slack thread');
	const mention = JSON.stringify({ type: 'event_callback', event: { type: 'app_mention', user: 'U_TEAM', text: '<@UBOT> what is the return window?', ts: '1700010000.0002', channel: 'C999TEAM' } });
	await call('POST', `/slack/events/${T}`, { body: mention, headers: slackSign('slack-signing-secret', mention) });
	let answered;
	for (let i = 0; i < 40 && !answered; i++) {
		await new Promise((r) => setTimeout(r, 150));
		answered = (await mockLog()).slack.find((m) => m.channel === 'C999TEAM');
	}
	assert.ok(answered, 'bot answered the mention');
	assert.equal(answered.thread_ts, '1700010000.0002');
	assert.match(answered.text, /30 days/);
	ok('internal team support: @mention in Slack answered from the KB in-thread');
	await admin('POST', `/tenants/${T}/threads/${TH}/status`, { status: 'open' });
	ok('admin can resume the bot (status open)');

	// ------------------------------------------------------------------
	section('Email channel');
	const msgId = `<${crypto.randomUUID()}@customer.test>`;
	const eml = [
		'From: Jo Customer <jo@customer.test>',
		'To: support@acme.test',
		'Subject: Question about returns',
		`Message-ID: ${msgId}`,
		'MIME-Version: 1.0',
		'Content-Type: text/plain; charset=utf-8',
		'',
		'Hi, how many days do I have to return an unused item?',
		'',
		'On Mon, Jan 5, 2026 at 9:00 AM Someone <s@x.test> wrote:',
		'> old quoted text',
		'',
	].join('\r\n');
	const em = await call('POST', '/__test/email?from=jo@customer.test&to=support@acme.test', { body: eml, headers: { 'content-type': 'message/rfc822' } });
	assert.equal(em.data.status, 'replied', JSON.stringify(em.data));
	const reply = em.data.replies[0];
	assert.equal(reply.from, 'support@acme.test');
	assert.equal(reply.to, 'jo@customer.test');
	assert.match(reply.raw, /^Subject: Re: Question about returns/m);
	assert.match(reply.raw, new RegExp(`In-Reply-To: ${msgId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
	const replyText = Buffer.from(reply.raw.split('Content-Transfer-Encoding: base64\r\n\r\n')[1].split('\r\n--')[0].replace(/\r\n/g, ''), 'base64').toString('utf8');
	assert.match(replyText, /30 days/);
	const ethread = await admin('GET', `/tenants/${T}/threads/${em.data.thread_id}`);
	assert.equal(ethread.channel, 'email');
	assert.equal(ethread.user_ref, 'jo@customer.test');
	ok('email() handler: KB answer, reply "Re: <subject>" with In-Reply-To, logged as an email thread (quoted text stripped)');
	const auto = await call('POST', '/__test/email?from=mailer-daemon@x.test&to=support@acme.test', { body: 'From: mailer-daemon@x.test\r\nSubject: Undelivered\r\n\r\nbounce', headers: { 'content-type': 'message/rfc822' } });
	assert.equal(auto.data.status, 'skipped');
	ok('bounces / auto-submitted mail are never auto-replied (loop protection)');
	// Wrangler's local email trigger, if this wrangler version exposes it.
	const native = await fetch(`${BASE}/cdn-cgi/handler/email?from=${encodeURIComponent('kim@customer.test')}&to=${encodeURIComponent('support@acme.test')}`, { method: 'POST', body: eml.replace(msgId, `<${crypto.randomUUID()}@customer.test>`).replace('Jo Customer <jo@customer.test>', 'Kim <kim@customer.test>') });
	if (native.ok) {
		let found = null;
		for (let i = 0; i < 30 && !found; i++) {
			await new Promise((r) => setTimeout(r, 200));
			found = (await admin('GET', `/tenants/${T}/threads?channel=email&q=kim@customer.test`)).data[0];
		}
		assert.ok(found, 'native email trigger created a thread');
		const nmsgs = await admin('GET', `/tenants/${T}/threads/${found.id}`);
		assert.ok(nmsgs.messages.some((m) => m.role === 'assistant' && /30 days/.test(m.content)));
		ok('wrangler local email trigger (/cdn-cgi/handler/email) ran the real email() handler + message.reply()');
	} else {
		console.log(`  - wrangler local email trigger not available (HTTP ${native.status}); covered by /__test/email`);
	}

	// ------------------------------------------------------------------
	section('KB versions, export, YAML, stats, rate limit');
	const v2 = await call('PUT', `/v1/documents/${DOC}`, { token: SECRET, body: { title: 'Returns policy', content: RETURNS.replace('30 days', '14 days'), content_type: 'text/markdown' } });
	assert.equal(v2.data.version, 2);
	const vers = (await call('GET', `/v1/documents/${DOC}/versions`, { token: SECRET })).data.data;
	assert.deepEqual(vers.map((v) => v.version), [2, 1]);
	const rb = await call('POST', `/v1/documents/${DOC}/rollback`, { token: SECRET, body: { version: 1 } });
	assert.equal(rb.data.version, 3);
	const after = await call('POST', '/v1/search', { token: SECRET, body: { query: 'return unused item days' } });
	assert.match(after.data.data[0].content, /30 days/);
	const ri = await call('POST', `/v1/documents/${DOC}/reindex`, { token: SECRET });
	assert.equal(ri.data.document.status, 'ready');
	ok('document versions: update -> v2, rollback copies v1 forward as v3, re-index works');
	const ej = await admin('GET', `/tenants/${T}/export?format=json`);
	assert.ok(ej.threads.some((t) => t.id === TH && t.messages.some((m) => m.role === 'agent')));
	const ec = await call('GET', `/admin/api/tenants/${T}/export?format=csv&thread=${TH}`, { token: ADMIN });
	assert.match(ec.headers.get('content-type'), /text\/csv/);
	assert.match(ec.data, /thread_id,channel,user_ref/);
	assert.match(ec.data, /Dana from support/);
	ok('conversation export: JSON (all threads) and CSV (one thread)');
	const yaml = (await call('GET', `/admin/api/tenants/${T}/config.yaml`, { token: ADMIN })).data;
	assert.match(yaml, /tenant:\n  id: acme-corp/);
	assert.match(yaml, /api_key: \$\{MOCK_LLM_KEY\}|api_key: "\$\{MOCK_LLM_KEY\}"/);
	assert.ok(!yaml.includes('k-bad'));
	const imp = await admin('POST', '/config/import', yaml.replace('tenant:\n  id: acme-corp\n  name: Acme Corp', 'tenant:\n  id: acme-copy\n  name: Acme Copy'), { headers: { 'content-type': 'application/yaml' } });
	assert.equal(imp.tenant, 'acme-copy');
	assert.equal(imp.created_tenant, true);
	assert.equal(imp.models.length, 3);
	await admin('DELETE', '/tenants/acme-copy');
	ok('YAML config export (secrets masked, ${ENV} refs kept) and import into a new tenant');
	const stats = await admin('GET', `/tenants/${T}/stats`);
	assert.ok(stats.totals.threads >= 4);
	assert.ok(stats.totals.cache_hits >= 1);
	assert.ok(stats.by_channel.some((c) => c.channel === 'email'));
	ok(`dashboard stats: ${stats.totals.threads} threads, ${stats.totals.messages} messages, ${stats.totals.cache_hits} cache hit(s), sentiment mix ${JSON.stringify(stats.sentiment)}`);
	await admin('PATCH', `/tenants/${T}`, { settings: { rate_limit: { widget_per_minute: 3 } } });
	const statuses = [];
	for (let i = 0; i < 5; i++) statuses.push((await call('POST', '/v1/threads', { token: WIDGET, body: {}, raw: true })).status);
	assert.deepEqual(statuses.slice(-2), [429, 429]);
	ok(`D1 rate limiting: widget key limited to 3/min -> ${statuses.join(',')}`);
	const del = await call('DELETE', `/v1/documents/${d3.data.document.id}`, { token: SECRET });
	assert.equal(del.data.deleted, true);
	ok('DELETE /v1/documents/{id}');
	console.log(`\nAll ${passed} smoke checks passed.`);
} finally {
	await mock.close();
}
