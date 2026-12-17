// Neutral embeddings provider layer with request batching (one subrequest embeds many chunks).
import type { ModelConfig } from '../db';
import { endpointUrl, ProviderError, type ProviderDeps } from './chat';
import { getPath, renderString, renderTemplate } from './template';
import { readJsonStream } from './stream';

export const DEFAULT_EMBED_BATCH = 64;

export function embedBatchSize(m: ModelConfig): number {
	const b = Number(m.params.batch_size);
	return Number.isInteger(b) && b > 0 ? Math.min(b, 2048) : DEFAULT_EMBED_BATCH;
}

export function buildEmbedRequest(m: ModelConfig, input: string[], apiKey: string): { url: string; init: RequestInit } {
	const vars: Record<string, unknown> = { model: m.model, input, input_first: input[0] ?? '', dimensions: m.dimensions ?? undefined, api_key: apiKey };
	const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
	let url: string;
	let body: unknown;
	if (m.format === 'custom' && m.schema) {
		url = renderString(m.endpoint.trim(), vars);
		body = renderTemplate(m.schema.request_template, vars);
		if (m.schema.headers) for (const [k, v] of Object.entries(m.schema.headers)) headers[k.toLowerCase()] = renderString(v, vars);
		else if (apiKey) headers.authorization = `Bearer ${apiKey}`;
	} else {
		url = endpointUrl(m.endpoint, '/embeddings', vars);
		const b: Record<string, unknown> = { ...((m.params.body as Record<string, unknown>) ?? {}), model: m.model, input };
		// Only send `dimensions` when asked: many OpenAI-compatible servers reject the field.
		if (m.params.send_dimensions && m.dimensions) b.dimensions = m.dimensions;
		body = b;
		if (apiKey) headers.authorization = `Bearer ${apiKey}`;
	}
	for (const [k, v] of Object.entries((m.params.headers as Record<string, string>) ?? {})) headers[k.toLowerCase()] = renderString(String(v), vars);
	return { url, init: { method: 'POST', headers, body: JSON.stringify(body) } };
}

function extractVectors(m: ModelConfig, j: any): number[][] {
	if (m.format === 'custom' && m.schema) {
		const v = getPath(j, m.schema.response_path);
		if (Array.isArray(v) && v.length && typeof v[0] === 'number') return [v as number[]]; // single vector
		if (Array.isArray(v)) return v as number[][];
		return [];
	}
	if (Array.isArray(j?.data)) {
		const rows = [...j.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
		return rows.map((r) => r.embedding);
	}
	if (Array.isArray(j?.embeddings)) return j.embeddings;
	return [];
}

/** Embeds one batch with one request. */
export async function embedOnce(deps: ProviderDeps, m: ModelConfig, input: string[]): Promise<number[][]> {
	const key = await deps.resolveKey(m);
	const { url, init } = buildEmbedRequest(m, input, key);
	deps.onRequest?.();
	let res: Response;
	try {
		res = await deps.fetch(url, init);
	} catch (e) {
		throw new ProviderError(`${m.name}: network error: ${(e as Error).message}`, 0, m.name);
	}
	if (!res.ok || !res.body) throw new ProviderError(`${m.name}: HTTP ${res.status} ${(await res.text()).slice(0, 500)}`, res.status, m.name);
	const j: any = await readJsonStream(res.body);
	if (j?.error) throw new ProviderError(`${m.name}: ${typeof j.error === 'string' ? j.error : j.error.message ?? JSON.stringify(j.error)}`, res.status, m.name);
	const vecs = extractVectors(m, j);
	if (vecs.length !== input.length) throw new ProviderError(`${m.name}: expected ${input.length} vectors, got ${vecs.length} (check response_path)`, res.status, m.name);
	for (const v of vecs) {
		if (!Array.isArray(v) || typeof v[0] !== 'number') throw new ProviderError(`${m.name}: response did not contain numeric vectors`, res.status, m.name);
		if (m.dimensions && v.length !== m.dimensions) throw new ProviderError(`${m.name}: model returned ${v.length} dimensions but ${m.dimensions} are configured`, res.status, m.name);
	}
	return vecs;
}

/** Embeds any number of texts, batching by the model's batch_size. */
export async function embedAll(deps: ProviderDeps, m: ModelConfig, input: string[]): Promise<number[][]> {
	const size = embedBatchSize(m);
	const out: number[][] = [];
	for (let i = 0; i < input.length; i += size) out.push(...(await embedOnce(deps, m, input.slice(i, i + size))));
	return out;
}

/**
 * Embeds with the primary embedding model. Falls back only to models serving the SAME model id and dimensions
 * (e.g. a second endpoint/region for the same model): vectors from a different model live in a different space.
 */
export async function embedWithFallback(deps: ProviderDeps, models: ModelConfig[], input: string[]): Promise<{ vectors: number[][]; model: ModelConfig }> {
	if (!models.length) throw new ProviderError('No embedding model configured for this tenant. Add one in the admin panel (Models).', 0);
	const primary = models[0];
	const errors: string[] = [];
	for (const m of models) {
		if (m !== primary && (m.model !== primary.model || m.dimensions !== primary.dimensions)) continue;
		try {
			return { vectors: await embedAll(deps, m, input), model: m };
		} catch (e) {
			errors.push((e as Error).message.slice(0, 300));
		}
	}
	throw new ProviderError(`All embedding models failed: ${errors.join(' | ')}`, 502);
}
