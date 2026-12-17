// Mock upstreams for the smoke test (and for local demos):
//   /llm/v1/chat/completions   OpenAI-compatible chat, always answers as SSE (stream:true)
//   /llm/v1/embeddings         OpenAI-compatible embeddings (deterministic bag-of-words vectors, 64 dims)
//   /bad/v1/chat/completions   always HTTP 503 (exercises the model fallback chain)
//   /custom/generate           a non-standard API streaming NDJSON {"token":{"text":"…"}} (custom schema mode)
//   /slack/api/chat.postMessage, /slack/hook   Slack Web API + incoming webhook
// Every request is logged; GET /__mock/log returns the log.
import http from 'node:http';

export const DIMS = 64;
export function embed(text) {
	const v = new Array(DIMS).fill(0);
	for (const w of String(text).toLowerCase().match(/[a-z0-9]+|[\u4e00-\u9fff]/g) ?? []) {
		let h = 2166136261;
		for (const ch of w) h = Math.imul(h ^ ch.codePointAt(0), 16777619);
		v[Math.abs(h) % DIMS] += 1;
	}
	const n = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1;
	return v.map((x) => x / n);
}

function answerFor(messages) {
	const system = messages.find((m) => m.role === 'system')?.content ?? '';
	const user = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
	if (/Rate the sentiment/.test(system)) return '-0.4';
	if (/connectivity test/.test(system)) return 'OK';
	const ctx = system.split('Knowledge-base context:')[1];
	if (!ctx) return `I could not find this in the knowledge base. Would you like to talk to a human agent? (you asked: ${user.slice(0, 80)})`;
	const first = ctx.match(/\[1\] ([^\n(]+)/);
	const title = first ? first[1].trim() : 'our docs';
	const words = user.toLowerCase().match(/[a-z]{4,}/g) ?? [];
	// Drop the "[n] Title (source)" headers and markdown headings so the reply quotes a real sentence.
	const body = ctx.split('\n').filter((l) => !/^\s*(\[\d+\]|#)/.test(l)).join('\n');
	const sentence = (body.split(/(?<=[.!?。])\s+/).find((s) => words.some((w) => s.toLowerCase().includes(w))) ?? '').trim();
	const turns = messages.filter((m) => m.role !== 'system').length;
	return `According to "${title}" [1]: ${sentence || 'see the linked article.'} (turns in context: ${turns})`;
}

export function startMock(port = 8799) {
	const log = { chat: [], embeddings: [], bad: [], custom: [], slack: [], hook: [] };
	let slackTs = 1700000000.0001;
	const send = (res, status, body, headers = {}) => {
		res.writeHead(status, { 'content-type': 'application/json', ...headers });
		res.end(typeof body === 'string' ? body : JSON.stringify(body));
	};
	const server = http.createServer(async (req, res) => {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const raw = Buffer.concat(chunks).toString('utf8');
		const url = new URL(req.url, `http://127.0.0.1:${port}`);
		const p = url.pathname;
		const body = () => JSON.parse(raw || '{}');
		try {
			if (p === '/__mock/log') return send(res, 200, log);
			if (p === '/__mock/reset') {
				for (const k of Object.keys(log)) log[k].length = 0;
				return send(res, 200, { ok: true });
			}
			if (p === '/llm/v1/chat/completions' && req.method === 'POST') {
				const b = body();
				log.chat.push({ auth: req.headers.authorization ?? null, model: b.model, stream: b.stream, messages: b.messages });
				const out = answerFor(b.messages);
				res.writeHead(200, { 'content-type': 'text/event-stream' });
				res.write(': keep-alive\n\n');
				for (let i = 0; i < out.length; i += 9) {
					res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: out.slice(i, i + 9) } }] })}\n\n`);
					await new Promise((r) => setTimeout(r, 2));
				}
				res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
				return res.end('data: [DONE]\n\n');
			}
			if (p === '/llm/v1/embeddings' && req.method === 'POST') {
				const b = body();
				const input = Array.isArray(b.input) ? b.input : [b.input];
				log.embeddings.push({ auth: req.headers.authorization ?? null, model: b.model, n: input.length });
				return send(res, 200, { object: 'list', model: b.model, data: input.map((s, index) => ({ object: 'embedding', index, embedding: embed(s) })) });
			}
			if (p === '/bad/v1/chat/completions') {
				log.bad.push({ at: Date.now() });
				return send(res, 503, { error: { message: 'mock: cheap model overloaded' } });
			}
			if (p === '/custom/generate' && req.method === 'POST') {
				const b = body();
				log.custom.push({ key: req.headers['x-api-key'] ?? null, body: b });
				const out = answerFor([{ role: 'system', content: b.instructions ?? '' }, { role: 'user', content: b.prompt ?? '' }]);
				res.writeHead(200, { 'content-type': 'application/x-ndjson' });
				for (let i = 0; i < out.length; i += 6) res.write(JSON.stringify({ token: { text: out.slice(i, i + 6) } }) + '\n');
				return res.end(JSON.stringify({ done: true }) + '\n');
			}
			if (p === '/slack/api/chat.postMessage') {
				const b = body();
				slackTs += 1;
				const ts = slackTs.toFixed(4);
				log.slack.push({ auth: req.headers.authorization, ...b, ts });
				return send(res, 200, { ok: true, channel: b.channel, ts });
			}
			if (p.startsWith('/slack/hook')) {
				log.hook.push(body());
				return send(res, 200, 'ok', { 'content-type': 'text/plain' });
			}
			send(res, 404, { error: 'mock: no route ' + p });
		} catch (e) {
			send(res, 500, { error: String(e) });
		}
	});
	return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, log, close: () => new Promise((r) => server.close(r)) })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const port = Number(process.env.MOCK_PORT || 8799);
	await startMock(port);
	console.log(`mock upstreams on http://127.0.0.1:${port}`);
}
