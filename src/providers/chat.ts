// Neutral chat provider layer. Every call is streamed from the provider (even when the client asked for a
// non-streamed answer, the text is assembled from the stream). No timeouts are applied to LLM calls.
import type { ModelConfig } from '../db';
import { getPath, renderString, renderTemplate } from './template';
import { detectFormat, ndjsonEvents, readJsonStream, sseEvents } from './stream';

export interface ChatMessage {
	role: 'system' | 'user' | 'assistant';
	content: string;
}
export interface ChatRequest {
	messages: ChatMessage[];
	temperature?: number;
	max_tokens?: number;
}
export interface ProviderDeps {
	fetch: typeof fetch;
	/** Plaintext API key for a model ('' if none). */
	resolveKey: (m: ModelConfig) => Promise<string>;
	/** Called before each outbound request (subrequest budget accounting). */
	onRequest?: () => void;
}

export class ProviderError extends Error {
	constructor(
		message: string,
		public status = 0,
		public model = '',
	) {
		super(message);
	}
}

/** Resolves the URL: a base like https://host/v1 gets the conventional suffix, a full URL is used as-is. */
export function endpointUrl(endpoint: string, suffix: '/chat/completions' | '/embeddings', vars: Record<string, unknown> = {}): string {
	const e = renderString(endpoint.trim(), vars);
	if (/\/(chat\/completions|completions|embeddings)(\?|$)/.test(e)) return e;
	try {
		const u = new URL(e);
		if (u.search) return e; // explicit query string: treat as full URL
	} catch {
		/* validated elsewhere */
	}
	return e.replace(/\/+$/, '') + suffix;
}

function templateVars(m: ModelConfig, req: ChatRequest, apiKey: string): Record<string, unknown> {
	const system = req.messages.filter((x) => x.role === 'system').map((x) => x.content).join('\n\n');
	const users = req.messages.filter((x) => x.role === 'user');
	return {
		model: m.model,
		messages: req.messages,
		messages_no_system: req.messages.filter((x) => x.role !== 'system'),
		messages_text: req.messages.map((x) => `${x.role}: ${x.content}`).join('\n\n'),
		system,
		prompt: users.length ? users[users.length - 1].content : '',
		temperature: req.temperature ?? (m.params.temperature as number | undefined) ?? 0.2,
		max_tokens: req.max_tokens ?? (m.params.max_tokens as number | undefined) ?? 800,
		stream: true,
		api_key: apiKey,
	};
}

export function buildChatRequest(m: ModelConfig, req: ChatRequest, apiKey: string): { url: string; init: RequestInit } {
	const vars = templateVars(m, req, apiKey);
	const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'text/event-stream, application/x-ndjson, application/json' };
	let body: unknown;
	let url: string;
	if (m.format === 'custom' && m.schema) {
		url = renderString(m.endpoint.trim(), vars);
		body = renderTemplate(m.schema.request_template, vars);
		if (m.schema.headers) for (const [k, v] of Object.entries(m.schema.headers)) headers[k.toLowerCase()] = renderString(v, vars);
		else if (apiKey) headers.authorization = `Bearer ${apiKey}`;
	} else {
		url = endpointUrl(m.endpoint, '/chat/completions', vars);
		const extra = (m.params.body as Record<string, unknown> | undefined) ?? {};
		body = { ...extra, model: m.model, messages: req.messages, stream: true, temperature: vars.temperature, max_tokens: vars.max_tokens };
		if (apiKey) headers.authorization = `Bearer ${apiKey}`;
	}
	const extraHeaders = (m.params.headers as Record<string, string> | undefined) ?? {};
	for (const [k, v] of Object.entries(extraHeaders)) headers[k.toLowerCase()] = renderString(String(v), vars);
	return { url, init: { method: 'POST', headers, body: JSON.stringify(body) } };
}

function openAiDelta(j: any): string {
	const c = j?.choices?.[0];
	if (!c) return '';
	return c.delta?.content ?? c.message?.content ?? c.text ?? '';
}
function openAiError(j: any): string | null {
	if (j && typeof j === 'object' && j.error) return typeof j.error === 'string' ? j.error : j.error.message || JSON.stringify(j.error);
	return null;
}
const asText = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : Array.isArray(v) ? v.map(asText).join('') : typeof v === 'object' ? '' : String(v));

/**
 * Streams one completion from one model. `onDelta` receives text pieces as they arrive.
 * Throws ProviderError on HTTP errors or provider error payloads.
 */
export async function streamChat(deps: ProviderDeps, m: ModelConfig, req: ChatRequest, onDelta: (d: string) => void | Promise<void>): Promise<string> {
	const key = await deps.resolveKey(m);
	const { url, init } = buildChatRequest(m, req, key);
	deps.onRequest?.();
	let res: Response;
	try {
		res = await deps.fetch(url, init);
	} catch (e) {
		throw new ProviderError(`${m.name}: network error: ${(e as Error).message}`, 0, m.name);
	}
	if (!res.ok || !res.body) {
		const t = res.body ? (await res.text()).slice(0, 500) : '';
		throw new ProviderError(`${m.name}: HTTP ${res.status} ${t}`, res.status, m.name);
	}
	const custom = m.format === 'custom' && m.schema ? m.schema : null;
	const fmt = detectFormat(res.headers.get('content-type'), custom?.stream_format ?? 'auto');
	const deltaOf = (j: unknown): string => (custom ? asText(getPath(j, custom.stream_path || custom.response_path)) : openAiDelta(j));
	const errorOf = (j: unknown): string | null => {
		if (custom?.error_path) {
			const e = getPath(j, custom.error_path);
			return e ? (typeof e === 'string' ? e : JSON.stringify(e)) : null;
		}
		return openAiError(j);
	};
	let out = '';
	const push = async (d: string) => {
		if (!d) return;
		out += d;
		await onDelta(d);
	};
	if (fmt === 'json') {
		const j = await readJsonStream(res.body);
		const err = errorOf(j);
		if (err) throw new ProviderError(`${m.name}: ${err}`, res.status, m.name);
		await push(custom ? asText(getPath(j, custom.response_path)) : openAiDelta(j));
	} else if (fmt === 'ndjson') {
		for await (const j of ndjsonEvents(res.body)) {
			const err = errorOf(j);
			if (err) throw new ProviderError(`${m.name}: ${err}`, res.status, m.name);
			await push(deltaOf(j));
		}
	} else {
		for await (const ev of sseEvents(res.body)) {
			const d = ev.data.trim();
			if (!d || d === '[DONE]') continue;
			let j: unknown;
			try {
				j = JSON.parse(d);
			} catch {
				continue; // non-JSON keep-alive
			}
			const err = errorOf(j) ?? (ev.event === 'error' ? d : null);
			if (err) throw new ProviderError(`${m.name}: ${err}`, res.status, m.name);
			await push(deltaOf(j));
		}
	}
	return out;
}

export interface ChainResult {
	text: string;
	model: ModelConfig;
	attempts: { model: string; error: string }[];
}

/**
 * Model fallback chain: tries models in order (cheapest first). Falls through to the next model when one fails before
 * emitting any text. If a model fails mid-stream, the chain only restarts when `restartable` (nothing reached a client yet).
 */
export async function runChain(
	deps: ProviderDeps,
	models: ModelConfig[],
	req: ChatRequest,
	onDelta: (d: string) => void | Promise<void>,
	opts: { restartable?: boolean } = {},
): Promise<ChainResult> {
	if (!models.length) throw new ProviderError('No chat model configured for this tenant. Add one in the admin panel (Models).', 0);
	const attempts: ChainResult['attempts'] = [];
	for (const m of models) {
		let emitted = false;
		let buffered = '';
		try {
			const text = await streamChat(deps, m, req, async (d) => {
				emitted = true;
				if (opts.restartable) buffered += d;
				else await onDelta(d);
			});
			if (opts.restartable && buffered) await onDelta(buffered);
			return { text, model: m, attempts };
		} catch (e) {
			attempts.push({ model: m.name, error: (e as Error).message.slice(0, 300) });
			if (emitted && !opts.restartable) throw e;
		}
	}
	throw new ProviderError(`All chat models failed: ${attempts.map((a) => a.error).join(' | ')}`, 502);
}
