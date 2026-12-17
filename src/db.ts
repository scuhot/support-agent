// Data access for tenants, API keys and model configs.
import type { Ctx, Env } from './env';
import { maskSecret, openSecret, sealSecret, updateSecret } from './crypto';
import { badRequest, conflict, notFound } from './http';
import { normalizeSettings, SECRET_NAMES, type Settings } from './settings';
import { b64url, now, safeJson, sha256Hex, uid } from './util';

// ---------------------------------------------------------------- tenants
export interface Tenant {
	id: string;
	name: string;
	settings: Settings;
	secrets: Record<string, string>;
	kb_version: number;
	created_at: number;
	updated_at: number;
}
interface TenantRow {
	id: string;
	name: string;
	settings: string;
	secrets: string;
	kb_version: number;
	created_at: number;
	updated_at: number;
}
const toTenant = (r: TenantRow): Tenant => ({ ...r, settings: normalizeSettings(safeJson(r.settings, {})), secrets: safeJson(r.secrets, {}) });

export const TENANT_ID_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

export async function getTenant(db: D1Database, id: string): Promise<Tenant | null> {
	const r = await db.prepare('SELECT * FROM tenants WHERE id = ?').bind(id).first<TenantRow>();
	return r ? toTenant(r) : null;
}
export async function mustTenant(db: D1Database, id: string): Promise<Tenant> {
	const t = await getTenant(db, id);
	if (!t) throw notFound(`Tenant ${id} not found`);
	return t;
}
export async function listTenants(db: D1Database): Promise<Tenant[]> {
	const r = await db.prepare('SELECT * FROM tenants ORDER BY created_at').all<TenantRow>();
	return r.results.map(toTenant);
}

export async function createTenant(env: Env, id: string, name: string, settings: unknown = {}): Promise<Tenant> {
	if (!TENANT_ID_RE.test(id)) throw badRequest('Tenant id must be 2-63 chars: lowercase letters, digits and dashes');
	if (await getTenant(env.DB, id)) throw conflict(`Tenant ${id} already exists`, 'tenant_exists');
	const s = normalizeSettings(settings);
	const t = now();
	await env.DB.prepare('INSERT INTO tenants (id, name, settings, secrets, kb_version, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
		.bind(id, name || id, JSON.stringify(s), '{}', t, t)
		.run();
	return (await getTenant(env.DB, id))!;
}

export async function updateTenant(env: Env, t: Tenant, patch: { name?: string; settings?: unknown; secrets?: Record<string, unknown> }): Promise<Tenant> {
	const settings = patch.settings !== undefined ? normalizeSettings(patch.settings, t.settings) : t.settings;
	const secrets = { ...t.secrets };
	if (patch.secrets) {
		for (const k of SECRET_NAMES) if (k in patch.secrets) secrets[k] = await updateSecret(env, secrets[k], patch.secrets[k]);
	}
	await env.DB.prepare('UPDATE tenants SET name = ?, settings = ?, secrets = ?, updated_at = ? WHERE id = ?')
		.bind(patch.name ?? t.name, JSON.stringify(settings), JSON.stringify(secrets), now(), t.id)
		.run();
	return (await getTenant(env.DB, t.id))!;
}

export const bumpKbVersion = (db: D1Database, tenantId: string) => db.prepare('UPDATE tenants SET kb_version = kb_version + 1, updated_at = ? WHERE id = ?').bind(now(), tenantId).run();

export function publicTenant(t: Tenant) {
	const secrets: Record<string, string> = {};
	for (const k of SECRET_NAMES) secrets[k] = maskSecret(t.secrets[k]);
	return { id: t.id, name: t.name, settings: t.settings, secrets, kb_version: t.kb_version, created_at: t.created_at, updated_at: t.updated_at };
}

export const tenantSecret = (env: Env, t: Tenant, name: (typeof SECRET_NAMES)[number]) => openSecret(env, t.secrets[name]);

// ---------------------------------------------------------------- API keys
export interface ApiKeyRow {
	id: string;
	tenant_id: string;
	name: string;
	prefix: string;
	key_hash: string;
	scope: 'full' | 'widget';
	revoked: number;
	created_at: number;
	last_used_at: number | null;
}

export function generateApiKey(scope: 'full' | 'widget'): string {
	return `${scope === 'widget' ? 'sa_pk_' : 'sa_sk_'}${b64url(crypto.getRandomValues(new Uint8Array(24)))}`;
}

/** Stores an API key hashed. `plain` may be supplied (YAML import); no length/format rules are imposed on it. */
export async function createApiKey(db: D1Database, tenantId: string, opts: { name?: string; scope?: 'full' | 'widget'; plain?: string } = {}) {
	const scope = opts.scope === 'widget' ? 'widget' : 'full';
	const plain = opts.plain || generateApiKey(scope);
	const hash = await sha256Hex(plain);
	const existing = await db.prepare('SELECT id, tenant_id FROM api_keys WHERE key_hash = ?').bind(hash).first<{ id: string; tenant_id: string }>();
	if (existing) {
		if (existing.tenant_id !== tenantId) throw conflict('This API key is already used by another tenant');
		return { id: existing.id, key: plain, existed: true };
	}
	const id = uid('key_');
	const prefix = plain.slice(0, Math.min(10, Math.max(4, plain.length - 4)));
	await db.prepare('INSERT INTO api_keys (id, tenant_id, name, prefix, key_hash, scope, revoked, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
		.bind(id, tenantId, opts.name ?? '', prefix, hash, scope, now())
		.run();
	return { id, key: plain, existed: false };
}

export async function findApiKey(db: D1Database, plain: string): Promise<ApiKeyRow | null> {
	return db.prepare('SELECT * FROM api_keys WHERE key_hash = ? AND revoked = 0').bind(await sha256Hex(plain)).first<ApiKeyRow>();
}

export async function listApiKeys(db: D1Database, tenantId: string) {
	const r = await db.prepare('SELECT id, name, prefix, scope, revoked, created_at, last_used_at FROM api_keys WHERE tenant_id = ? ORDER BY created_at').bind(tenantId).all();
	return r.results;
}

// ---------------------------------------------------------------- models
export interface CustomSchema {
	/** JSON request body with {{placeholders}}. A string that is exactly "{{x}}" is replaced by the raw value (array/object/number). */
	request_template: unknown;
	/** Extra headers, may contain placeholders such as {{api_key}}. Default for custom format: Authorization: Bearer {{api_key}} when a key is set. */
	headers?: Record<string, string>;
	/** JSON path to the answer text (chat, non-streamed) or to the vectors (embeddings, e.g. "data[*].embedding"). */
	response_path: string;
	/** Chat: how the provider streams. auto = by content-type. */
	stream_format?: 'auto' | 'sse' | 'ndjson' | 'json';
	/** Chat: JSON path to the text delta inside each streamed event. */
	stream_path?: string;
	/** Optional JSON path to an error message inside a response/event. */
	error_path?: string;
}

export interface ModelConfig {
	id: string;
	tenant_id: string;
	type: 'chat' | 'embedding';
	name: string;
	endpoint: string;
	api_key: string; // stored form
	model: string;
	format: 'openai-compatible' | 'custom';
	schema: CustomSchema | null;
	dimensions: number | null;
	priority: number;
	enabled: boolean;
	params: Record<string, unknown>;
	created_at: number;
	updated_at: number;
}
interface ModelRow extends Omit<ModelConfig, 'schema' | 'params' | 'enabled'> {
	schema: string | null;
	params: string;
	enabled: number;
}
const toModel = (r: ModelRow): ModelConfig => ({ ...r, schema: safeJson(r.schema, null), params: safeJson(r.params, {}), enabled: !!r.enabled });

export async function listModels(db: D1Database, tenantId: string, type?: 'chat' | 'embedding', enabledOnly = false): Promise<ModelConfig[]> {
	let sql = 'SELECT * FROM models WHERE tenant_id = ?';
	const args: unknown[] = [tenantId];
	if (type) (sql += ' AND type = ?'), args.push(type);
	if (enabledOnly) sql += ' AND enabled = 1';
	sql += ' ORDER BY type, priority, created_at';
	const r = await db.prepare(sql).bind(...args).all<ModelRow>();
	return r.results.map(toModel);
}

export async function getModel(db: D1Database, tenantId: string, id: string): Promise<ModelConfig> {
	const r = await db.prepare('SELECT * FROM models WHERE tenant_id = ? AND id = ?').bind(tenantId, id).first<ModelRow>();
	if (!r) throw notFound('Model not found');
	return toModel(r);
}

export function publicModel(m: ModelConfig) {
	return { ...m, api_key: maskSecret(m.api_key) };
}

export interface ModelInput {
	type?: string;
	name?: string;
	endpoint?: string;
	api_key?: string;
	model?: string;
	format?: string;
	schema?: unknown;
	dimensions?: number | null;
	priority?: number;
	enabled?: boolean;
	params?: Record<string, unknown>;
}

export function validateModelInput(i: ModelInput, partial = false): void {
	if (!partial || i.type !== undefined) if (i.type !== 'chat' && i.type !== 'embedding') throw badRequest('type must be "chat" or "embedding"');
	if (!partial || i.name !== undefined) if (!i.name || typeof i.name !== 'string' || i.name.length > 100) throw badRequest('name is required (max 100 chars)');
	if (!partial || i.endpoint !== undefined) {
		try {
			const u = new URL(String(i.endpoint));
			if (!/^https?:$/.test(u.protocol)) throw 0;
		} catch {
			throw badRequest('endpoint must be an http(s) URL');
		}
	}
	if (i.format !== undefined && i.format !== 'openai-compatible' && i.format !== 'custom') throw badRequest('format must be "openai-compatible" or "custom"');
	if (i.format === 'custom') {
		const s = i.schema as CustomSchema | undefined;
		if (!s || typeof s !== 'object' || s.request_template === undefined || !s.response_path) throw badRequest('custom format needs schema.request_template and schema.response_path');
	}
	if (i.dimensions !== undefined && i.dimensions !== null && (!Number.isInteger(i.dimensions) || i.dimensions < 1 || i.dimensions > 8192)) throw badRequest('dimensions must be an integer 1..8192');
}

function normalizeSchema(s: unknown): CustomSchema | null {
	if (!s) return null;
	const o = (typeof s === 'string' ? safeJson(s, null) : s) as CustomSchema | null;
	if (!o) throw badRequest('schema must be JSON');
	if (typeof o.request_template === 'string') {
		const t = safeJson(o.request_template, undefined);
		if (t === undefined) throw badRequest('schema.request_template must be valid JSON');
		o.request_template = t;
	}
	return o;
}

export async function createModel(env: Env, tenantId: string, i: ModelInput): Promise<ModelConfig> {
	validateModelInput(i);
	const exists = await env.DB.prepare('SELECT id FROM models WHERE tenant_id = ? AND type = ? AND name = ?').bind(tenantId, i.type, i.name).first();
	if (exists) throw conflict(`A ${i.type} model named "${i.name}" already exists`, 'model_exists');
	const id = uid('mdl_');
	const t = now();
	let priority = i.priority;
	if (priority === undefined) {
		const r = await env.DB.prepare('SELECT COALESCE(MAX(priority), -1) + 1 AS p FROM models WHERE tenant_id = ? AND type = ?').bind(tenantId, i.type).first<{ p: number }>();
		priority = r?.p ?? 0;
	}
	await env.DB.prepare(
		'INSERT INTO models (id, tenant_id, type, name, endpoint, api_key, model, format, schema, dimensions, priority, enabled, params, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
	)
		.bind(
			id,
			tenantId,
			i.type,
			i.name,
			String(i.endpoint).trim(),
			await sealSecret(env, i.api_key ?? ''),
			i.model ?? '',
			i.format ?? 'openai-compatible',
			i.format === 'custom' ? JSON.stringify(normalizeSchema(i.schema)) : null,
			i.type === 'embedding' ? (i.dimensions ?? null) : null,
			priority,
			i.enabled === false ? 0 : 1,
			JSON.stringify(i.params ?? {}),
			t,
			t,
		)
		.run();
	return getModel(env.DB, tenantId, id);
}

export async function updateModel(env: Env, tenantId: string, id: string, i: ModelInput): Promise<ModelConfig> {
	const m = await getModel(env.DB, tenantId, id);
	validateModelInput({ ...i, format: i.format ?? (i.schema !== undefined ? m.format : undefined) }, true);
	const format = (i.format ?? m.format) as ModelConfig['format'];
	const schema = i.schema !== undefined ? normalizeSchema(i.schema) : m.schema;
	if (format === 'custom' && (!schema || !schema.response_path)) throw badRequest('custom format needs schema.request_template and schema.response_path');
	await env.DB.prepare(
		'UPDATE models SET name = ?, endpoint = ?, api_key = ?, model = ?, format = ?, schema = ?, dimensions = ?, priority = ?, enabled = ?, params = ?, updated_at = ? WHERE id = ? AND tenant_id = ?',
	)
		.bind(
			i.name ?? m.name,
			(i.endpoint ?? m.endpoint).trim(),
			await updateSecret(env, m.api_key, i.api_key),
			i.model ?? m.model,
			format,
			format === 'custom' ? JSON.stringify(schema) : null,
			m.type === 'embedding' ? (i.dimensions !== undefined ? i.dimensions : m.dimensions) : null,
			i.priority ?? m.priority,
			i.enabled === undefined ? (m.enabled ? 1 : 0) : i.enabled ? 1 : 0,
			JSON.stringify(i.params ?? m.params),
			now(),
			id,
			tenantId,
		)
		.run();
	return getModel(env.DB, tenantId, id);
}

/** Sets the fallback order: ids in the given order get priority 0, 1, 2 ... */
export async function reorderModels(db: D1Database, tenantId: string, type: string, ids: string[]): Promise<void> {
	const stmts = ids.map((id, i) => db.prepare('UPDATE models SET priority = ?, updated_at = ? WHERE id = ? AND tenant_id = ? AND type = ?').bind(i, now(), id, tenantId, type));
	if (stmts.length) await db.batch(stmts);
}

export async function deleteModel(db: D1Database, tenantId: string, id: string): Promise<void> {
	await db.prepare('DELETE FROM models WHERE id = ? AND tenant_id = ?').bind(id, tenantId).run();
}

export type { Ctx };
