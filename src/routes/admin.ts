// Admin API (/admin/api/*): ADMIN_TOKEN bearer and/or Cloudflare Access JWT.
import type { Ctx } from '../env';
import { authAdmin } from '../auth';
import {
	createApiKey,
	createModel,
	createTenant,
	deleteModel,
	getModel,
	listApiKeys,
	listModels,
	listTenants,
	mustTenant,
	publicModel,
	publicTenant,
	reorderModels,
	updateModel,
	updateTenant,
	type ModelConfig,
	type ModelInput,
} from '../db';
import { badRequest, json, match, notFound, readJson } from '../http';
import { streamChat } from '../providers/chat';
import { embedOnce } from '../providers/embed';
import { providerDeps } from '../providers/deps';
import { deleteDocument, getDocument, listDocuments, listVersions, processPending, reindexDocument, reindexTenant, retryErrored, rollbackDocument, upsertDocument } from '../kb/documents';
import { searchKb } from '../kb/search';
import { resolveBackend } from '../kb/vectors';
import { exportConversations, listMessages, listThreads, mustThread, publicMessage, publicThread, setStatus, tenantStats } from '../threads';
import { addAgentReply, requestHandoff } from '../handoff';
import { applyConfig, buildConfigYaml, parseConfigYaml } from '../config';
import { postToSlack } from '../slack';
import { intParam, parseUpload } from './shared';
import { sealSecret } from '../crypto';
import { now } from '../util';

export async function handleAdmin(c: Ctx, req: Request, url: URL): Promise<Response> {
	const who = await authAdmin(c, req);
	const path = url.pathname.replace(/^\/admin\/api/, '').replace(/\/+$/, '') || '/';
	const m = req.method;
	let p: Record<string, string> | null;

	if (path === '/me') return json({ ...who, vectorize: !!c.env.VECTORIZE, app: c.env.APP_NAME ?? 'Support Agent' });

	// ---- tenants
	if (path === '/tenants' && m === 'GET') return json({ data: (await listTenants(c.db)).map(publicTenant) });
	if (path === '/tenants' && m === 'POST') {
		const b = await readJson<{ id?: string; name?: string; settings?: unknown; create_keys?: boolean }>(req);
		const t = await createTenant(c.env, String(b.id ?? ''), String(b.name ?? b.id ?? ''), b.settings);
		const keys: Record<string, string> = {};
		if (b.create_keys !== false) {
			keys.secret = (await createApiKey(c.db, t.id, { name: 'default secret key', scope: 'full' })).key;
			keys.widget = (await createApiKey(c.db, t.id, { name: 'default widget key', scope: 'widget' })).key;
		}
		return json({ tenant: publicTenant(t), keys }, 201);
	}
	if ((p = match('/tenants/:t', path))) {
		const t = await mustTenant(c.db, p.t);
		if (m === 'GET') return json({ ...publicTenant(t), vector_backend: resolveBackend(c, t) });
		if (m === 'PATCH') {
			const b = await readJson<{ name?: string; settings?: unknown; secrets?: Record<string, unknown> }>(req);
			return json(publicTenant(await updateTenant(c.env, t, b)));
		}
		if (m === 'DELETE') {
			const listed = await c.env.DOCS.list({ prefix: `t/${t.id}/` });
			if (listed.objects.length) await c.env.DOCS.delete(listed.objects.map((o) => o.key));
			await c.db.batch([
				c.db.prepare('DELETE FROM chunks WHERE tenant_id = ?').bind(t.id),
				c.db.prepare('DELETE FROM messages WHERE tenant_id = ?').bind(t.id),
				c.db.prepare('DELETE FROM document_versions WHERE tenant_id = ?').bind(t.id),
				c.db.prepare('DELETE FROM documents WHERE tenant_id = ?').bind(t.id),
				c.db.prepare('DELETE FROM threads WHERE tenant_id = ?').bind(t.id),
				c.db.prepare('DELETE FROM models WHERE tenant_id = ?').bind(t.id),
				c.db.prepare('DELETE FROM api_keys WHERE tenant_id = ?').bind(t.id),
				c.db.prepare('DELETE FROM tenants WHERE id = ?').bind(t.id),
			]);
			return json({ deleted: true });
		}
	}

	const tm = path.match(/^\/tenants\/([^/]+)(\/.*)$/);
	if (!tm) {
		if (path === '/config/import' && m === 'POST') {
			const text = await req.text();
			const cfg = parseConfigYaml(text);
			return json(await applyConfig(c.env, cfg));
		}
		if (path === '/config/validate' && m === 'POST') {
			const cfg = parseConfigYaml(await req.text());
			return json({ ok: true, tenant: cfg.tenant.id, chat_models: cfg.chat_models.length, embedding_models: cfg.embedding_models.length });
		}
		throw notFound();
	}
	const t = await mustTenant(c.db, decodeURIComponent(tm[1]));
	const sub = tm[2];

	// ---- API keys
	if (sub === '/keys' && m === 'GET') return json({ data: await listApiKeys(c.db, t.id) });
	if (sub === '/keys' && m === 'POST') {
		const b = await readJson<{ name?: string; scope?: 'full' | 'widget' }>(req);
		const k = await createApiKey(c.db, t.id, { name: b.name, scope: b.scope });
		return json({ id: k.id, key: k.key, scope: b.scope === 'widget' ? 'widget' : 'full', note: 'Shown once. Store it now.' }, 201);
	}
	if ((p = match('/keys/:k', sub)) && m === 'DELETE') {
		await c.db.prepare('UPDATE api_keys SET revoked = 1 WHERE id = ? AND tenant_id = ?').bind(p.k, t.id).run();
		return json({ revoked: true });
	}

	// ---- models
	if (sub === '/models' && m === 'GET') return json({ data: (await listModels(c.db, t.id)).map(publicModel) });
	if (sub === '/models' && m === 'POST') return json(publicModel(await createModel(c.env, t.id, await readJson<ModelInput>(req))), 201);
	if (sub === '/models/reorder' && m === 'POST') {
		const b = await readJson<{ type?: string; ids?: string[] }>(req);
		if (!b.type || !Array.isArray(b.ids)) throw badRequest('type and ids[] are required');
		await reorderModels(c.db, t.id, b.type, b.ids);
		return json({ data: (await listModels(c.db, t.id, b.type as 'chat' | 'embedding')).map(publicModel) });
	}
	if (sub === '/models/test' && m === 'POST') {
		// test an unsaved draft
		const b = await readJson<ModelInput & { id?: string }>(req);
		// Without a new key, an existing model's stored key is used (the key never leaves the Worker).
		const storedKey = b.api_key === undefined && b.id ? (await getModel(c.db, t.id, b.id)).api_key : '';
		const draft: ModelConfig = {
			id: 'draft',
			tenant_id: t.id,
			type: b.type === 'embedding' ? 'embedding' : 'chat',
			name: b.name || 'draft',
			endpoint: String(b.endpoint ?? ''),
			api_key: b.api_key ? await sealSecret(c.env, b.api_key) : storedKey,
			model: b.model ?? '',
			format: b.format === 'custom' ? 'custom' : 'openai-compatible',
			schema: (typeof b.schema === 'string' ? JSON.parse(b.schema) : b.schema) ?? null,
			dimensions: b.dimensions ?? null,
			priority: 0,
			enabled: true,
			params: b.params ?? {},
			created_at: now(),
			updated_at: now(),
		};
		if (draft.schema && typeof draft.schema.request_template === 'string') draft.schema.request_template = JSON.parse(draft.schema.request_template);
		return json(await testModel(c, draft));
	}
	if ((p = match('/models/:id', sub))) {
		if (m === 'GET') return json(publicModel(await getModel(c.db, t.id, p.id)));
		if (m === 'PATCH') return json(publicModel(await updateModel(c.env, t.id, p.id, await readJson<ModelInput>(req))));
		if (m === 'DELETE') {
			await deleteModel(c.db, t.id, p.id);
			return json({ deleted: true });
		}
	}
	if ((p = match('/models/:id/test', sub)) && m === 'POST') return json(await testModel(c, await getModel(c.db, t.id, p.id)));

	// ---- knowledge base
	if (sub === '/documents' && m === 'GET') return json(await listDocuments(c.db, t.id, { limit: intParam(url, 'limit', 200), offset: intParam(url, 'offset', 0), q: url.searchParams.get('q') ?? undefined }));
	if (sub === '/documents' && m === 'POST') {
		const r = await upsertDocument(c, t, await parseUpload(req, url));
		return json(r, r.unchanged ? 200 : 201);
	}
	if ((p = match('/documents/:id', sub))) {
		if (m === 'GET') {
			const d = await getDocument(c.db, t.id, p.id);
			const obj = await c.env.DOCS.get(`t/${t.id}/docs/${d.id}/v${intParam(url, 'version', d.current_version)}.txt`);
			const chunks = await c.db.prepare('SELECT idx, state, length(content) AS chars FROM chunks WHERE document_id = ? ORDER BY idx').bind(d.id).all();
			return json({ ...d, text: obj ? await obj.text() : null, chunks: chunks.results });
		}
		if (m === 'DELETE') {
			await deleteDocument(c, t, p.id);
			return json({ deleted: true });
		}
	}
	if ((p = match('/documents/:id/versions', sub)) && m === 'GET') return json({ data: await listVersions(c.db, t.id, p.id) });
	if ((p = match('/documents/:id/rollback', sub)) && m === 'POST') {
		const b = await readJson<{ version?: number }>(req);
		if (!Number.isInteger(b.version)) throw badRequest('version (integer) is required');
		return json(await rollbackDocument(c, t, p.id, b.version!));
	}
	if ((p = match('/documents/:id/reindex', sub)) && m === 'POST') return json(await reindexDocument(c, t, p.id));
	if (sub === '/reindex' && m === 'POST') return json(await reindexTenant(c, t));
	if (sub === '/kb/process' && m === 'POST') {
		if (url.searchParams.get('retry') === '1') await retryErrored(c.db, t.id);
		return json(await processPending(c, { tenantId: t.id }));
	}
	if (sub === '/search' && m === 'POST') {
		const b = await readJson<{ query?: string; threshold?: number; limit?: number }>(req);
		if (!b.query) throw badRequest('query is required');
		const started = Date.now();
		const data = await searchKb(c, t, b.query, { threshold: b.threshold, limit: b.limit });
		return json({ data, ms: Date.now() - started, backend: resolveBackend(c, t) });
	}

	// ---- conversations
	if (sub === '/threads' && m === 'GET') {
		const r = await listThreads(c.db, t.id, {
			status: url.searchParams.get('status') || undefined,
			channel: url.searchParams.get('channel') || undefined,
			q: url.searchParams.get('q') || undefined,
			limit: intParam(url, 'limit', 50),
			offset: intParam(url, 'offset', 0),
		});
		return json({ data: r.data.map(publicThread), total: r.total });
	}
	if ((p = match('/threads/:id', sub)) && m === 'GET') {
		const th = await mustThread(c.db, t.id, p.id);
		return json({ ...publicThread(th), messages: (await listMessages(c.db, th.id)).map(publicMessage) });
	}
	if ((p = match('/threads/:id/reply', sub)) && m === 'POST') {
		const b = await readJson<{ content?: string }>(req);
		if (!b.content?.trim()) throw badRequest('content is required');
		const th = await mustThread(c.db, t.id, p.id);
		if (th.status !== 'handoff') await requestHandoff(c, t, th, 'agent replied from admin panel');
		const id = await addAgentReply(c, t, th, b.content.trim(), { mirrorToSlack: true, agent: who.email ?? 'admin' });
		return json({ id }, 201);
	}
	if ((p = match('/threads/:id/handoff', sub)) && m === 'POST') {
		const b = (await req.json().catch(() => ({}))) as { reason?: string };
		return json(await requestHandoff(c, t, await mustThread(c.db, t.id, p.id), b.reason ?? 'admin'));
	}
	if ((p = match('/threads/:id/status', sub)) && m === 'POST') {
		const b = await readJson<{ status?: 'open' | 'handoff' | 'closed' }>(req);
		await mustThread(c.db, t.id, p.id);
		await setStatus(c.db, t.id, p.id, b.status ?? 'open');
		return json({ status: b.status ?? 'open' });
	}
	if (sub === '/export' && m === 'GET') {
		const fmt = url.searchParams.get('format') === 'csv' ? 'csv' : 'json';
		const e = await exportConversations(c.db, t.id, { format: fmt, threadId: url.searchParams.get('thread') ?? undefined, since: intParam(url, 'since', 0) });
		return new Response(e.body, { headers: { 'content-type': e.contentType, 'content-disposition': `attachment; filename="${e.filename}"` } });
	}
	if (sub === '/stats' && m === 'GET') return json(await tenantStats(c.db, t.id, Math.min(Math.max(intParam(url, 'days', 14), 1), 90)));

	// ---- config & integrations
	if (sub === '/config.yaml' && m === 'GET') {
		const y = buildConfigYaml(t, await listModels(c.db, t.id), { includeDefaults: url.searchParams.get('defaults') === '1' });
		return new Response(y, { headers: { 'content-type': 'application/yaml; charset=utf-8', 'content-disposition': `attachment; filename="${t.id}.yaml"` } });
	}
	if (sub === '/slack/test' && m === 'POST') {
		const fake = { id: 'test', tenant_id: t.id, channel: 'api', user_ref: '', subject: '', status: 'open', handoff_reason: null, handoff_at: null, slack_channel: null, slack_ts: null, sentiment: null, message_count: 0, metadata: '{}', created_at: 0, updated_at: 0 } as const;
		const r = await postToSlack(c, t, { ...fake }, `:white_check_mark: Support Agent test message for *${t.name}*`, { root: true });
		return json({ ok: true, mode: t.settings.slack.mode, result: r });
	}
	throw notFound();
}

async function testModel(c: Ctx, m: ModelConfig) {
	const started = Date.now();
	try {
		if (m.type === 'embedding') {
			const [v] = await embedOnce(providerDeps(c), m, ['Support Agent connectivity test']);
			return { ok: true, type: 'embedding', dimensions: v.length, sample: v.slice(0, 4), ms: Date.now() - started };
		}
		let first = 0;
		const text = await streamChat(providerDeps(c), m, { messages: [{ role: 'system', content: 'You are a connectivity test.' }, { role: 'user', content: 'Reply with the single word: OK' }], max_tokens: 16, temperature: 0 }, () => {
			if (!first) first = Date.now() - started;
		});
		return { ok: true, type: 'chat', reply: text.slice(0, 500), first_token_ms: first, ms: Date.now() - started, streamed: true };
	} catch (e) {
		return { ok: false, error: (e as Error).message, ms: Date.now() - started };
	}
}
