// KB + RAG pipeline against the real SQL schema (node:sqlite D1 shim), in-memory R2 and mocked providers.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createModel, createTenant, getTenant, updateTenant } from '../../src/db';
import { listVersions, processPending, rollbackDocument, upsertDocument, deleteDocument } from '../../src/kb/documents';
import { searchKb } from '../../src/kb/search';
import { converse } from '../../src/chat/rag';
import { createThread, listMessages } from '../../src/threads';
import { requestHandoff } from '../../src/handoff';
import { fakeEmbed, makeCtx, openAiDeltas, sseResponse } from './helpers';

let llmCalls: any[] = [];
let embedCalls = 0;
beforeEach(() => {
	llmCalls = [];
	embedCalls = 0;
	vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
		const body = JSON.parse(init.body as string);
		if (url.endsWith('/embeddings')) {
			embedCalls++;
			return new Response(JSON.stringify({ data: body.input.map((s: string, index: number) => ({ index, embedding: fakeEmbed(s) })) }), { headers: { 'content-type': 'application/json' } });
		}
		llmCalls.push(body);
		const sys = body.messages[0].content as string;
		const cited = sys.includes('Knowledge-base context') ? 'Per our policy [1], returns are accepted within 30 days.' : 'I am not sure.';
		return sseResponse(openAiDeltas(cited));
	});
});
afterEach(() => vi.unstubAllGlobals());

async function setup(settings: any = {}) {
	const c = makeCtx();
	const t0 = await createTenant(c.env, 'acme', 'Acme', { knowledge_base: { chunk_size: 300, chunk_overlap: 50, similarity_threshold: 0.3, max_documents: 2 }, ...settings });
	await createModel(c.env, 'acme', { type: 'chat', name: 'main', endpoint: 'https://llm.test/v1', api_key: 'k', model: 'm' });
	await createModel(c.env, 'acme', { type: 'embedding', name: 'emb', endpoint: 'https://emb.test/v1', api_key: 'k', model: 'e', dimensions: 64, params: { batch_size: 4 } });
	return { c, t: (await getTenant(c.db, t0.id))! };
}
const RETURNS = '# Returns policy\n\nAcme accepts returns within 30 days of delivery. Items must be unused and in the original box.\n\nRefunds go back to the original payment method within 7 business days.';
const SHIPPING = '# Shipping\n\nWe ship worldwide. Standard shipping takes 3 to 5 business days. Express shipping is available at checkout.';

describe('knowledge base pipeline', () => {
	it('chunks, batch-embeds, searches with scores, versions, rolls back and enforces the document limit', async () => {
		const { c, t } = await setup();
		const r1 = await upsertDocument(c, t, { title: 'Returns', content: RETURNS, content_type: 'text/markdown' });
		expect(r1.version).toBe(1);
		expect(r1.pending).toBe(0);
		expect(r1.document.status).toBe('ready');
		const t2 = (await getTenant(c.db, 'acme'))!;
		await upsertDocument(c, t2, { title: 'Shipping', content: SHIPPING, content_type: 'text/markdown' });

		const hits = await searchKb(c, (await getTenant(c.db, 'acme'))!, 'how many days do I have to return an unused item');
		expect(hits[0].title).toBe('Returns');
		expect(hits[0].score).toBeGreaterThan(0.3);
		expect(hits.every((h, i) => i === 0 || h.score <= hits[i - 1].score)).toBe(true);

		// unchanged re-upload is a no-op, changed content makes v2, rollback copies v1 forward as v3
		const same = await upsertDocument(c, t2, { id: r1.document.id, content: RETURNS, content_type: 'text/markdown' });
		expect(same.unchanged).toBe(true);
		const v2 = await upsertDocument(c, t2, { id: r1.document.id, title: 'Returns', content: RETURNS.replace('30 days', '14 days'), content_type: 'text/markdown' });
		expect(v2.version).toBe(2);
		const rb = await rollbackDocument(c, t2, r1.document.id, 1);
		expect(rb.version).toBe(3);
		const vers = await listVersions(c.db, 'acme', r1.document.id);
		expect(vers.map((v: any) => v.version)).toEqual([3, 2, 1]);
		expect((vers[0] as any).note).toBe('rollback to v1');
		const after = await searchKb(c, (await getTenant(c.db, 'acme'))!, 'return within 30 days');
		expect(after[0].content).toContain('30 days');

		await expect(upsertDocument(c, t2, { title: 'Third', content: 'x y z', content_type: 'text/plain' })).rejects.toMatchObject({ code: 'kb_limit' });
		await deleteDocument(c, t2, r1.document.id);
		expect([...c.env.DOCS.map.keys()].some((k: string) => k.includes(r1.document.id))).toBe(false);
	});

	it('defers embedding when the subrequest budget runs out and finishes later (cron path)', async () => {
		const { c, t } = await setup({ knowledge_base: { chunk_size: 100, chunk_overlap: 0, similarity_threshold: 0.3 } });
		c.budget.max = 5; // reserve 4 -> one batch inline
		const long = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} talks about topic ${i} in some detail here.`).join('\n\n');
		const r = await upsertDocument(c, t, { title: 'Long', content: long, content_type: 'text/plain' });
		expect(r.indexed).toBe(4);
		expect(r.pending).toBeGreaterThan(0);
		expect(r.document.status).toBe('indexing');
		const cron = makeCtx();
		Object.assign(cron, { env: c.env, db: c.db });
		const done = await processPending(cron, {});
		expect(done.pending).toBe(0);
		expect((await c.db.prepare('SELECT status FROM documents').first()).status).toBe('ready');
	});
});

describe('conversation turns', () => {
	it('answers with RAG citations, stores the thread, keeps memory, and goes silent after handoff', async () => {
		const { c, t } = await setup();
		await upsertDocument(c, t, { title: 'Returns', content: RETURNS, content_type: 'text/markdown' });
		const tenant = (await getTenant(c.db, 'acme'))!;
		const th = await createThread(c.db, 'acme', { channel: 'web' });
		const r = await converse(c, { tenant, thread: th, userText: 'Can I return an unused item within 30 days of delivery?' });
		expect(r.text).toContain('[1]');
		expect(r.citations[0].title).toBe('Returns');
		expect(r.sentiment).not.toBeNull();
		expect(llmCalls[0].stream).toBe(true);
		expect(llmCalls[0].messages[0].content).toContain('Knowledge-base context');

		await converse(c, { tenant, thread: th, userText: 'And the refund?' });
		expect(llmCalls[1].messages.filter((m: any) => m.role !== 'system').map((m: any) => m.role)).toEqual(['user', 'assistant', 'user']);

		await requestHandoff(c, tenant, th, 'wants a person');
		const silent = await converse(c, { tenant, thread: th, userText: 'hello? anyone?' });
		expect(silent.handoff).toBe(true);
		expect(silent.text).toBe('');
		expect(llmCalls.length).toBe(2);
		const msgs = await listMessages(c.db, th.id);
		expect(msgs.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'system', 'user']);
	});

	it('auto-hands off on strongly negative sentiment when configured', async () => {
		const { c, t } = await setup();
		const tenant = await updateTenant(c.env, t, { settings: { chat: { auto_handoff_sentiment: -0.5 } } });
		const th = await createThread(c.db, 'acme', { channel: 'web' });
		const r = await converse(c, { tenant, thread: th, userText: 'This is terrible, worst service ever, I am furious!!' });
		expect(r.handoff).toBe(true);
		expect(r.text).toBe(tenant.settings.chat.handoff_message);
		expect(llmCalls.length).toBe(0);
	});
});
