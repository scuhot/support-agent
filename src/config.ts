// YAML config import/export, matching the spec schema:
//   tenant {id, name, api_key}, chat_models[], embedding_models[], knowledge_base{}, widget{}
// plus optional extension sections (chat, rate_limit, vector, slack, email) using the same keys as tenant settings.
import { parse, stringify } from 'yaml';
import type { Env } from './env';
import { createApiKey, createModel, createTenant, getTenant, listModels, updateModel, updateTenant, type ModelConfig, type Tenant, TENANT_ID_RE } from './db';
import { badRequest } from './http';
import { isEnvRef, MASK } from './crypto';
import { DEFAULT_SETTINGS, normalizeSettings } from './settings';
import { isObj } from './util';

export interface ModelYaml {
	name: string;
	type: 'chat' | 'embedding';
	endpoint: string;
	api_key?: string;
	model: string;
	format?: 'openai-compatible' | 'custom';
	schema?: Record<string, unknown>;
	dimensions?: number;
	priority?: number;
	enabled?: boolean;
	params?: Record<string, unknown>;
}
export interface ConfigYaml {
	tenant: { id: string; name?: string; api_key?: string };
	chat_models: ModelYaml[];
	embedding_models: ModelYaml[];
	settings: Record<string, unknown>;
}

const SETTINGS_SECTIONS = ['knowledge_base', 'widget', 'chat', 'rate_limit', 'vector', 'slack', 'email'] as const;

/** Parses + validates YAML into a normalised structure. Throws a 400 with every problem listed. */
export function parseConfigYaml(text: string): ConfigYaml {
	let doc: unknown;
	try {
		doc = parse(text);
	} catch (e) {
		throw badRequest(`Invalid YAML: ${(e as Error).message}`, 'invalid_yaml');
	}
	if (!isObj(doc)) throw badRequest('Config must be a YAML mapping', 'invalid_config');
	const errors: string[] = [];
	const tenant = doc.tenant as Record<string, unknown> | undefined;
	if (!isObj(tenant) || typeof tenant.id !== 'string') errors.push('tenant.id is required');
	else if (!TENANT_ID_RE.test(tenant.id)) errors.push('tenant.id must be lowercase letters, digits and dashes (2-63 chars)');

	const models = (key: 'chat_models' | 'embedding_models', type: 'chat' | 'embedding'): ModelYaml[] => {
		const list = doc && (doc as Record<string, unknown>)[key];
		if (list === undefined || list === null) return [];
		if (!Array.isArray(list)) {
			errors.push(`${key} must be a list`);
			return [];
		}
		const names = new Set<string>();
		return list.map((m, i) => {
			const p = `${key}[${i}]`;
			if (!isObj(m)) {
				errors.push(`${p} must be a mapping`);
				return null as unknown as ModelYaml;
			}
			if (typeof m.name !== 'string' || !m.name) errors.push(`${p}.name is required`);
			else if (names.has(m.name)) errors.push(`${p}.name "${m.name}" is duplicated`);
			else names.add(m.name);
			if (m.type !== undefined && m.type !== type) errors.push(`${p}.type must be "${type}"`);
			if (typeof m.endpoint !== 'string' || !/^https?:\/\//.test(m.endpoint)) errors.push(`${p}.endpoint must be an http(s) URL`);
			if (m.api_key !== undefined && m.api_key !== null && typeof m.api_key !== 'string') errors.push(`${p}.api_key must be a string`);
			const format = m.format ?? 'openai-compatible';
			if (format !== 'openai-compatible' && format !== 'custom') errors.push(`${p}.format must be openai-compatible or custom`);
			if (format === 'custom' && (!isObj(m.schema) || m.schema.request_template === undefined || !m.schema.response_path)) errors.push(`${p}.schema needs request_template and response_path for format: custom`);
			if (type === 'embedding' && m.dimensions !== undefined && (!Number.isInteger(m.dimensions) || (m.dimensions as number) < 1)) errors.push(`${p}.dimensions must be a positive integer`);
			return {
				name: String(m.name ?? ''),
				type,
				endpoint: String(m.endpoint ?? ''),
				api_key: typeof m.api_key === 'string' ? m.api_key : undefined,
				model: String(m.model ?? ''),
				format: format as ModelYaml['format'],
				schema: isObj(m.schema) ? m.schema : undefined,
				dimensions: typeof m.dimensions === 'number' ? m.dimensions : undefined,
				priority: typeof m.priority === 'number' ? m.priority : i,
				enabled: typeof m.enabled === 'boolean' ? m.enabled : true,
				params: isObj(m.params) ? m.params : undefined,
			};
		});
	};
	const chat_models = models('chat_models', 'chat');
	const embedding_models = models('embedding_models', 'embedding');
	const settings: Record<string, unknown> = {};
	for (const s of SETTINGS_SECTIONS) {
		const v = (doc as Record<string, unknown>)[s];
		if (v === undefined || v === null) continue;
		if (!isObj(v)) errors.push(`${s} must be a mapping`);
		else settings[s] = v;
	}
	if (errors.length) throw badRequest(`Invalid config: ${errors.join('; ')}`, 'invalid_config');
	return { tenant: { id: String(tenant!.id), name: typeof tenant!.name === 'string' ? tenant!.name : undefined, api_key: typeof tenant!.api_key === 'string' ? tenant!.api_key : undefined }, chat_models, embedding_models, settings };
}

function modelYaml(m: ModelConfig): Record<string, unknown> {
	const o: Record<string, unknown> = {
		name: m.name,
		type: m.type,
		endpoint: m.endpoint,
		api_key: m.api_key ? (isEnvRef(m.api_key) ? m.api_key : MASK) : '',
		model: m.model,
	};
	if (m.type === 'embedding') o.dimensions = m.dimensions ?? undefined;
	o.format = m.format;
	if (m.format === 'custom' && m.schema) o.schema = m.schema;
	o.priority = m.priority;
	if (!m.enabled) o.enabled = false;
	if (Object.keys(m.params).length) o.params = m.params;
	return o;
}

/** Exports a tenant as YAML. Encrypted secrets are masked ("********" = keep existing on re-import); ${ENV} references are kept. */
export function buildConfigYaml(t: Tenant, models: ModelConfig[], opts: { includeDefaults?: boolean } = {}): string {
	const s = t.settings;
	const doc: Record<string, unknown> = {
		tenant: { id: t.id, name: t.name, api_key: '${SUPPORT_AGENT_API_KEY}' },
		chat_models: models.filter((m) => m.type === 'chat').map(modelYaml),
		embedding_models: models.filter((m) => m.type === 'embedding').map(modelYaml),
		knowledge_base: s.knowledge_base,
		widget: s.widget,
		chat: s.chat,
		rate_limit: s.rate_limit,
		vector: s.vector,
		slack: s.slack,
		email: s.email,
	};
	if (!opts.includeDefaults) {
		for (const k of ['chat', 'rate_limit', 'vector', 'slack', 'email'] as const) {
			if (JSON.stringify(s[k]) === JSON.stringify(DEFAULT_SETTINGS[k])) delete doc[k];
		}
	}
	const header =
		'# Support Agent configuration (import in Admin -> Settings or POST /admin/api/config/import)\n' +
		'# api_key: "${ENV_VAR}" is resolved from Worker secrets; "********" keeps the key already stored.\n';
	return header + stringify(doc, { lineWidth: 0 });
}

export interface ImportResult {
	tenant: string;
	created_tenant: boolean;
	models: { name: string; type: string; action: 'created' | 'updated' }[];
	api_key?: 'created' | 'existing' | 'skipped';
}

/** Applies a parsed config: creates/updates the tenant, its settings and models (matched by type + name). */
export async function applyConfig(env: Env, cfg: ConfigYaml): Promise<ImportResult> {
	let t = await getTenant(env.DB, cfg.tenant.id);
	const created = !t;
	if (!t) t = await createTenant(env, cfg.tenant.id, cfg.tenant.name ?? cfg.tenant.id, normalizeSettings(cfg.settings));
	else t = await updateTenant(env, t, { name: cfg.tenant.name, settings: cfg.settings });
	const existing = await listModels(env.DB, t.id);
	const out: ImportResult = { tenant: t.id, created_tenant: created, models: [] };
	for (const m of [...cfg.chat_models, ...cfg.embedding_models]) {
		const prev = existing.find((e) => e.type === m.type && e.name === m.name);
		const input = { ...m, api_key: m.api_key === MASK ? undefined : m.api_key, schema: m.schema };
		if (prev) {
			await updateModel(env, t.id, prev.id, input);
			out.models.push({ name: m.name, type: m.type, action: 'updated' });
		} else {
			await createModel(env, t.id, { ...input, api_key: input.api_key ?? '' });
			out.models.push({ name: m.name, type: m.type, action: 'created' });
		}
	}
	let k = cfg.tenant.api_key;
	if (k && isEnvRef(k)) {
		const v = env[k.trim().slice(2, -1)];
		k = typeof v === 'string' ? v : undefined; // resolve "${VAR}" from Worker secrets when set
	}
	if (!k || k === MASK) out.api_key = 'skipped';
	else out.api_key = (await createApiKey(env.DB, t.id, { name: 'yaml import', scope: 'full', plain: k })).existed ? 'existing' : 'created';
	return out;
}
