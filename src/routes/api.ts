// Public API (/v1/*): tenant-scoped by API key, rate limited in D1.
import type { Ctx } from '../env';
import { authApi, type ApiAuth } from '../auth';
import { listModels } from '../db';
import { badRequest, forbidden, json, match, notFound, readJson } from '../http';
import { enforceRateLimit } from '../ratelimit';
import { completionBody, converse, converseStream } from '../chat/rag';
import { embedWithFallback } from '../providers/embed';
import { providerDeps } from '../providers/deps';
import { deleteDocument, getDocument, listDocuments, listVersions, reindexDocument, rollbackDocument, upsertDocument } from '../kb/documents';
import { searchKb } from '../kb/search';
import { createThread, getThread, listMessages, listThreads, mustThread, publicMessage, publicThread } from '../threads';
import { requestHandoff } from '../handoff';
import { intParam, lastUser, parseMessages, parseUpload } from './shared';
import { estimateTokens } from '../util';

function areaOf(path: string): string {
	if (path === '/v1/chat/completions') return 'chat';
	if (path.startsWith('/v1/threads')) return 'threads';
	if (path === '/v1/handoff') return 'handoff';
	return path.split('/')[2] || '';
}

export async function handleApi(c: Ctx, req: Request, url: URL): Promise<Response> {
	const path = url.pathname.replace(/\/+$/, '');
	const area = areaOf(path);
	const auth = await authApi(c, req, area);
	const { tenant } = auth;
	const rl = tenant.settings.rate_limit;
	const isPoll = req.method === 'GET' && /^\/v1\/threads\/[^/]+(\/messages)?$/.test(path);
	const ip = req.headers.get('cf-connecting-ip') || 'local';
	const limit = auth.key.scope === 'widget' ? (isPoll ? rl.widget_per_minute * 4 : rl.widget_per_minute) : rl.per_minute;
	const rlKey = auth.key.scope === 'widget' ? `${isPoll ? 'p' : 'w'}:${auth.key.id}:${ip}` : `k:${auth.key.id}`;
	const r = await enforceRateLimit(c.db, rlKey, limit);
	const res = await route(c, req, url, path, auth);
	const out = new Response(res.body, res);
	out.headers.set('x-ratelimit-limit', String(r.limit));
	out.headers.set('x-ratelimit-remaining', String(r.remaining));
	return out;
}

async function route(c: Ctx, req: Request, url: URL, path: string, auth: ApiAuth): Promise<Response> {
	const { tenant } = auth;
	const m = req.method;
	let p: Record<string, string> | null;

	// ---- chat completions with RAG
	if (path === '/v1/chat/completions' && m === 'POST') {
		const body = await readJson<Record<string, unknown>>(req);
		if (body.tenant_id !== undefined && body.tenant_id !== tenant.id) throw forbidden('tenant_id does not match the API key', 'tenant_mismatch');
		const messages = parseMessages(body.messages);
		const { text, history } = lastUser(messages);
		let thread = typeof body.thread_id === 'string' ? await getThread(c.db, tenant.id, body.thread_id) : null;
		if (body.thread_id && !thread) throw notFound('Thread not found');
		if (!thread) {
			const channel = auth.key.scope === 'widget' ? 'web' : body.channel === 'web' ? 'web' : 'api';
			thread = await createThread(c.db, tenant.id, { channel, user_ref: typeof body.user === 'string' ? body.user : '', subject: text.slice(0, 120) });
		}
		const input = {
			tenant,
			thread,
			userText: text,
			clientHistory: history,
			model: typeof body.model === 'string' && auth.key.scope === 'full' ? body.model : undefined,
			temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
			max_tokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
		};
		if (body.stream === true) return converseStream(c, input);
		const r = await converse(c, input);
		return json(completionBody(r), 200, { 'x-sa-cache': r.cached ? 'HIT' : 'MISS', 'x-sa-thread-id': r.thread_id });
	}

	// ---- embeddings (proxy to the tenant's embedding model, OpenAI response shape)
	if (path === '/v1/embeddings' && m === 'POST') {
		const body = await readJson<{ input?: unknown; model?: string }>(req);
		const input = typeof body.input === 'string' ? [body.input] : Array.isArray(body.input) && body.input.every((x) => typeof x === 'string') ? (body.input as string[]) : null;
		if (!input || !input.length) throw badRequest('input must be a string or an array of strings');
		if (input.length > 512) throw badRequest('at most 512 inputs per request');
		let models = await listModels(c.db, tenant.id, 'embedding', true);
		if (body.model) {
			const i = models.findIndex((x) => x.name === body.model || x.model === body.model);
			if (i > 0) models = [models[i], ...models.filter((_, j) => j !== i)];
		}
		const { vectors, model } = await embedWithFallback(providerDeps(c), models, input);
		const tokens = input.reduce((a, s) => a + estimateTokens(s), 0);
		return json({ object: 'list', data: vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })), model: model.model || model.name, usage: { prompt_tokens: tokens, total_tokens: tokens } });
	}

	// ---- documents
	if (path === '/v1/documents' && m === 'POST') {
		const up = await parseUpload(req, url);
		const r = await upsertDocument(c, tenant, up);
		return json(r, r.unchanged ? 200 : 201);
	}
	if (path === '/v1/documents' && m === 'GET') {
		return json(await listDocuments(c.db, tenant.id, { limit: intParam(url, 'limit', 100), offset: intParam(url, 'offset', 0), q: url.searchParams.get('q') ?? undefined }));
	}
	if ((p = match('/v1/documents/:id', path))) {
		if (m === 'GET') return json(await getDocument(c.db, tenant.id, p.id));
		if (m === 'DELETE') {
			await deleteDocument(c, tenant, p.id);
			return json({ deleted: true, id: p.id });
		}
		if (m === 'PUT') {
			const up = await parseUpload(req, url);
			return json(await upsertDocument(c, tenant, { ...up, id: p.id }));
		}
	}
	if ((p = match('/v1/documents/:id/versions', path)) && m === 'GET') return json({ data: await listVersions(c.db, tenant.id, p.id) });
	if ((p = match('/v1/documents/:id/rollback', path)) && m === 'POST') {
		const b = await readJson<{ version?: number }>(req);
		if (!Number.isInteger(b.version)) throw badRequest('version (integer) is required');
		return json(await rollbackDocument(c, tenant, p.id, b.version!));
	}
	if ((p = match('/v1/documents/:id/reindex', path)) && m === 'POST') return json(await reindexDocument(c, tenant, p.id));
	if (path === '/v1/search' && m === 'POST') {
		const b = await readJson<{ query?: string; threshold?: number; limit?: number }>(req);
		if (!b.query) throw badRequest('query is required');
		return json({ data: await searchKb(c, tenant, b.query, { threshold: b.threshold, limit: b.limit }) });
	}

	// ---- threads
	if (path === '/v1/threads' && m === 'POST') {
		const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
		const channel = auth.key.scope === 'widget' ? 'web' : (b.channel as string);
		const t = await createThread(c.db, tenant.id, { channel, user_ref: b.user_ref as string, subject: b.subject as string, metadata: b.metadata });
		return json(publicThread(t), 201);
	}
	if (path === '/v1/threads' && m === 'GET') {
		if (auth.key.scope !== 'full') throw forbidden();
		const r = await listThreads(c.db, tenant.id, { status: url.searchParams.get('status') ?? undefined, channel: url.searchParams.get('channel') ?? undefined, limit: intParam(url, 'limit', 50), offset: intParam(url, 'offset', 0) });
		return json({ data: r.data.map(publicThread), total: r.total });
	}
	if ((p = match('/v1/threads/:id', path)) && m === 'GET') {
		const t = await mustThread(c.db, tenant.id, p.id);
		const msgs = await listMessages(c.db, t.id, { after: intParam(url, 'after', 0) });
		return json({ ...publicThread(t), messages: msgs.filter((x) => auth.key.scope === 'full' || x.role !== 'system').map(publicMessage) });
	}
	if ((p = match('/v1/threads/:id/messages', path)) && m === 'GET') {
		const t = await mustThread(c.db, tenant.id, p.id);
		const msgs = await listMessages(c.db, t.id, { after: intParam(url, 'after', 0) });
		return json({ thread_id: t.id, status: t.status, data: msgs.filter((x) => auth.key.scope === 'full' || x.role !== 'system').map(publicMessage) });
	}

	// ---- handoff
	if (path === '/v1/handoff' && m === 'POST') {
		const b = await readJson<{ thread_id?: string; reason?: string }>(req);
		if (!b.thread_id) throw badRequest('thread_id is required');
		if (auth.key.scope === 'widget' && !tenant.settings.widget.handoff_enabled) throw forbidden('Human handoff is disabled for this widget');
		const t = await mustThread(c.db, tenant.id, b.thread_id);
		const r = await requestHandoff(c, tenant, t, String(b.reason ?? '').slice(0, 500));
		return json({ thread_id: t.id, ...r, message: tenant.settings.chat.handoff_message });
	}
	throw notFound(`No route for ${m} ${path}`);
}
