import { describe, expect, it, vi } from 'vitest';
import { buildChatRequest, endpointUrl, runChain, streamChat, type ProviderDeps } from '../../src/providers/chat';
import { buildEmbedRequest, embedAll, embedWithFallback } from '../../src/providers/embed';
import type { ModelConfig } from '../../src/db';
import { openAiDeltas, sseResponse } from './helpers';

const model = (o: Partial<ModelConfig> = {}): ModelConfig => ({
	id: 'm',
	tenant_id: 't',
	type: 'chat',
	name: 'prov',
	endpoint: 'https://llm.example/v1',
	api_key: 'k',
	model: 'model-a',
	format: 'openai-compatible',
	schema: null,
	dimensions: null,
	priority: 0,
	enabled: true,
	params: {},
	created_at: 0,
	updated_at: 0,
	...o,
});
const deps = (f: (url: string, init: RequestInit) => Response | Promise<Response>, key = 'secret-key'): ProviderDeps & { calls: { url: string; init: RequestInit }[] } => {
	const calls: { url: string; init: RequestInit }[] = [];
	return { calls, fetch: (async (u: any, i: any) => (calls.push({ url: String(u), init: i }), f(String(u), i))) as typeof fetch, resolveKey: async () => key };
};
const msgs = [
	{ role: 'system' as const, content: 'sys' },
	{ role: 'user' as const, content: 'hello?' },
];

describe('endpoint resolution', () => {
	it('appends the conventional path to a base URL, keeps full URLs', () => {
		expect(endpointUrl('https://x/v1', '/chat/completions')).toBe('https://x/v1/chat/completions');
		expect(endpointUrl('https://x/v1/', '/embeddings')).toBe('https://x/v1/embeddings');
		expect(endpointUrl('https://x/openai/chat/completions', '/chat/completions')).toBe('https://x/openai/chat/completions');
		expect(endpointUrl('https://x/run?model={{model}}', '/chat/completions', { model: 'q' })).toBe('https://x/run?model=q');
	});
});

describe('openai-compatible chat', () => {
	it('always requests a stream, sends bearer auth, no timeout/abort signal', () => {
		const { url, init } = buildChatRequest(model(), { messages: msgs }, 'sk');
		const body = JSON.parse(init.body as string);
		expect(url).toBe('https://llm.example/v1/chat/completions');
		expect(body.stream).toBe(true);
		expect(body.model).toBe('model-a');
		expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk');
		expect(init.signal).toBeUndefined();
	});
	it('omits authorization when no key is configured', () => {
		const { init } = buildChatRequest(model(), { messages: msgs }, '');
		expect((init.headers as Record<string, string>).authorization).toBeUndefined();
	});
	it('assembles streamed SSE deltas', async () => {
		const d = deps(() => sseResponse(openAiDeltas('Hello there, friend!')));
		const pieces: string[] = [];
		const text = await streamChat(d, model(), { messages: msgs }, (x) => void pieces.push(x));
		expect(text).toBe('Hello there, friend!');
		expect(pieces.length).toBeGreaterThan(2);
	});
	it('accepts gateways that ignore stream=true and return JSON', async () => {
		const d = deps(() => new Response(JSON.stringify({ choices: [{ message: { content: 'whole' } }] }), { headers: { 'content-type': 'application/json' } }));
		expect(await streamChat(d, model(), { messages: msgs }, () => {})).toBe('whole');
	});
	it('throws on HTTP errors and on in-stream error payloads', async () => {
		await expect(streamChat(deps(() => new Response('nope', { status: 500 })), model(), { messages: msgs }, () => {})).rejects.toThrow(/HTTP 500/);
		await expect(streamChat(deps(() => sseResponse([{ error: { message: 'quota' } }])), model(), { messages: msgs }, () => {})).rejects.toThrow(/quota/);
	});
	it('does not validate API key length or format', async () => {
		const d = deps(() => sseResponse(openAiDeltas('ok')), 'x');
		expect(await streamChat(d, model(), { messages: msgs }, () => {})).toBe('ok');
		expect((d.calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer x');
	});
});

describe('custom schema chat', () => {
	const custom = model({
		format: 'custom',
		endpoint: 'https://odd.example/generate/{{model}}',
		schema: {
			request_template: { prompt: '{{messages_text}}', sys: '{{system}}', cfg: { temp: '{{temperature}}', stream: '{{stream}}' } },
			headers: { 'x-api-key': '{{api_key}}' },
			response_path: 'result.text',
			stream_path: 'token.text',
			error_path: 'fault',
		},
	});
	it('renders URL, body and headers from the template', () => {
		const { url, init } = buildChatRequest(custom, { messages: msgs, temperature: 0.5 }, 'KEY');
		expect(url).toBe('https://odd.example/generate/model-a');
		expect(JSON.parse(init.body as string)).toEqual({ prompt: 'system: sys\n\nuser: hello?', sys: 'sys', cfg: { temp: 0.5, stream: true } });
		const h = init.headers as Record<string, string>;
		expect(h['x-api-key']).toBe('KEY');
		expect(h.authorization).toBeUndefined();
	});
	it('parses NDJSON streams with stream_path', async () => {
		const body = ['{"token":{"text":"Hel"}}', '{"token":{"text":"lo"}}', '{"done":true}'].join('\n');
		const d = deps(() => new Response(body, { headers: { 'content-type': 'application/x-ndjson' } }));
		expect(await streamChat(d, custom, { messages: msgs }, () => {})).toBe('Hello');
	});
	it('parses SSE streams with stream_path', async () => {
		const d = deps(() => sseResponse([{ token: { text: 'A' } }, { token: { text: 'B' } }], { done: false }));
		expect(await streamChat(d, custom, { messages: msgs }, () => {})).toBe('AB');
	});
	it('reads a single JSON response with response_path and detects error_path', async () => {
		const ok = deps(() => new Response(JSON.stringify({ result: { text: 'full answer' } }), { headers: { 'content-type': 'application/json' } }));
		expect(await streamChat(ok, custom, { messages: msgs }, () => {})).toBe('full answer');
		const bad = deps(() => new Response(JSON.stringify({ fault: 'model overloaded' }), { headers: { 'content-type': 'application/json' } }));
		await expect(streamChat(bad, custom, { messages: msgs }, () => {})).rejects.toThrow(/overloaded/);
	});
});

describe('fallback chain', () => {
	const cheap = model({ id: 'a', name: 'cheap', endpoint: 'https://cheap/v1' });
	const pricey = model({ id: 'b', name: 'pricey', endpoint: 'https://pricey/v1' });
	it('falls through to the next model when one fails before streaming', async () => {
		const d = deps((u) => (u.startsWith('https://cheap') ? new Response('down', { status: 503 }) : sseResponse(openAiDeltas('from pricey'))));
		const r = await runChain(d, [cheap, pricey], { messages: msgs }, () => {});
		expect(r.text).toBe('from pricey');
		expect(r.model.name).toBe('pricey');
		expect(r.attempts[0].model).toBe('cheap');
		expect(d.calls.map((c) => c.url)).toEqual(['https://cheap/v1/chat/completions', 'https://pricey/v1/chat/completions']);
	});
	it('uses the first (cheapest) model when it works', async () => {
		const d = deps(() => sseResponse(openAiDeltas('cheap ok')));
		const r = await runChain(d, [cheap, pricey], { messages: msgs }, () => {});
		expect(r.model.name).toBe('cheap');
		expect(d.calls.length).toBe(1);
	});
	it('does not restart after text reached the client, unless restartable', async () => {
		const broken = () => {
			const enc = new TextEncoder();
			return new Response(
				new ReadableStream({
					start(c) {
						c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`));
						c.enqueue(enc.encode(`data: ${JSON.stringify({ error: { message: 'boom' } })}\n\n`));
						c.close();
					},
				}),
				{ headers: { 'content-type': 'text/event-stream' } },
			);
		};
		const d1 = deps((u) => (u.startsWith('https://cheap') ? broken() : sseResponse(openAiDeltas('second'))));
		await expect(runChain(d1, [cheap, pricey], { messages: msgs }, () => {})).rejects.toThrow(/boom/);
		const d2 = deps((u) => (u.startsWith('https://cheap') ? broken() : sseResponse(openAiDeltas('second'))));
		const got: string[] = [];
		const r = await runChain(d2, [cheap, pricey], { messages: msgs }, (x) => void got.push(x), { restartable: true });
		expect(r.text).toBe('second');
		expect(got.join('')).toBe('second');
	});
	it('reports every failure when all models fail, and requires at least one model', async () => {
		const d = deps(() => new Response('x', { status: 500 }));
		await expect(runChain(d, [cheap, pricey], { messages: msgs }, () => {})).rejects.toThrow(/All chat models failed/);
		await expect(runChain(d, [], { messages: msgs }, () => {})).rejects.toThrow(/No chat model/);
	});
});

describe('embeddings', () => {
	const emb = model({ type: 'embedding', name: 'emb', model: 'e-small', dimensions: 3, params: { batch_size: 2 } });
	it('batches inputs (one request per batch) and orders by index', async () => {
		const d = deps((_, init) => {
			const b = JSON.parse(init.body as string);
			return new Response(JSON.stringify({ data: b.input.map((s: string, i: number) => ({ index: i, embedding: [s.length, i, 1] })).reverse() }), { headers: { 'content-type': 'application/json' } });
		});
		const v = await embedAll(d, emb, ['a', 'bb', 'ccc', 'dddd', 'eeeee']);
		expect(d.calls.length).toBe(3);
		expect(v.map((x) => x[0])).toEqual([1, 2, 3, 4, 5]);
		expect(JSON.parse(d.calls[0].init.body as string).dimensions).toBeUndefined();
	});
	it('sends dimensions only when params.send_dimensions is set', () => {
		const { init } = buildEmbedRequest({ ...emb, params: { send_dimensions: true } }, ['x'], 'k');
		expect(JSON.parse(init.body as string).dimensions).toBe(3);
	});
	it('supports custom request/response schemas', async () => {
		const c = model({ type: 'embedding', format: 'custom', dimensions: 2, endpoint: 'https://e.example/embed', schema: { request_template: { texts: '{{input}}', m: '{{model}}' }, headers: { 'x-key': '{{api_key}}' }, response_path: 'vectors[*].values' } });
		const d = deps((_, init) => {
			const b = JSON.parse(init.body as string);
			return new Response(JSON.stringify({ vectors: b.texts.map(() => ({ values: [0.1, 0.2] })) }));
		});
		expect(await embedAll(d, c, ['a', 'b'])).toEqual([[0.1, 0.2], [0.1, 0.2]]);
		expect((d.calls[0].init.headers as Record<string, string>)['x-key']).toBe('secret-key');
	});
	it('rejects vectors whose size does not match the configured dimensions', async () => {
		const d = deps(() => new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2] }] })));
		await expect(embedAll(d, emb, ['x'])).rejects.toThrow(/2 dimensions but 3/);
	});
	it('falls back only to the same model id + dimensions', async () => {
		const other = { ...emb, id: 'o', name: 'other-model', model: 'different', endpoint: 'https://other/v1' };
		const mirror = { ...emb, id: 'r', name: 'mirror', endpoint: 'https://mirror/v1' };
		const d = deps((u) => (u.startsWith('https://llm.example') ? new Response('x', { status: 500 }) : new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, 2, 3] }] }))));
		const r = await embedWithFallback(d, [emb, other, mirror], ['q']);
		expect(r.model.name).toBe('mirror');
		expect(d.calls.some((c) => c.url.startsWith('https://other'))).toBe(false);
	});
});
