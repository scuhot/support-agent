// One conversation turn: sentiment -> (handoff relay | auto handoff) -> history -> retrieval -> cache -> model chain.
// Used by the API/widget (streamed or not), the email handler and Slack mentions.
import type { Ctx } from '../env';
import { listModels, type ModelConfig, type Tenant } from '../db';
import { HttpError } from '../http';
import { runChain, type ChatMessage, ProviderError } from '../providers/chat';
import { providerDeps } from '../providers/deps';
import { searchKb, type SearchHit } from '../kb/search';
import { addMessages, recentMessages, type Thread } from '../threads';
import { relayCustomerMessage, requestHandoff } from '../handoff';
import { reportError } from '../sentry';
import { estimateTokens, sha256Hex } from '../util';
import { cacheGet, cacheKey, cachePut } from './cache';
import { lexiconSentiment, parseLlmSentiment, SENTIMENT_PROMPT } from './sentiment';

export interface Citation {
	index: number;
	document_id: string;
	title: string;
	source: string;
	score: number;
	snippet: string;
}

export function citationsOf(hits: SearchHit[]): Citation[] {
	return hits.map((h, i) => ({ index: i + 1, document_id: h.document_id, title: h.title, source: h.source, score: h.score, snippet: h.content.slice(0, 240) }));
}

export function buildSystemPrompt(t: Tenant, hits: SearchHit[]): string {
	const base = t.settings.chat.system_prompt;
	if (!hits.length) return `${base}\n\nNo knowledge-base context matched this question.`;
	const ctx = hits.map((h, i) => `[${i + 1}] ${h.title}${h.source ? ` (${h.source})` : ''}\n${h.content}`).join('\n\n---\n\n');
	return `${base}\n\nKnowledge-base context:\n\n${ctx}`;
}

/** Orders chat models for the fallback chain; `start` (a model or provider name) moves that model to the front. */
export async function chatChain(c: Ctx, t: Tenant, start?: string): Promise<ModelConfig[]> {
	const models = await listModels(c.db, t.id, 'chat', true);
	if (!start) return models;
	const i = models.findIndex((m) => m.name === start || m.model === start || m.id === start);
	return i <= 0 ? models : [models[i], ...models.slice(0, i), ...models.slice(i + 1)];
}

export async function scoreSentiment(c: Ctx, t: Tenant, text: string): Promise<number | null> {
	const mode = t.settings.chat.sentiment;
	if (mode === 'off') return null;
	if (mode === 'llm') {
		try {
			const models = await chatChain(c, t);
			const r = await runChain(providerDeps(c), models.slice(0, 1), { messages: [{ role: 'system', content: SENTIMENT_PROMPT }, { role: 'user', content: text.slice(0, 2000) }], temperature: 0, max_tokens: 8 }, () => {}, { restartable: true });
			const s = parseLlmSentiment(r.text);
			if (s !== null) return s;
		} catch {
			/* fall back to the lexicon */
		}
	}
	return lexiconSentiment(text).score;
}

export interface TurnInput {
	tenant: Tenant;
	thread: Thread;
	userText: string;
	/** Client-supplied prior turns (used when the thread has no stored history yet, e.g. stateless API calls). */
	clientHistory?: ChatMessage[];
	model?: string;
	temperature?: number;
	max_tokens?: number;
	external_id?: string;
}

export interface TurnMeta {
	thread_id: string;
	citations: Citation[];
	handoff: boolean;
	cached: boolean;
	sentiment: number | null;
}
export interface TurnResult extends TurnMeta {
	text: string;
	model: string;
	message_id?: number;
	usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

interface Prepared {
	meta: TurnMeta;
	/** Already-final text (handoff relay, auto handoff, cache hit). */
	final?: { text: string; model: string };
	messages?: ChatMessage[];
	models?: ModelConfig[];
	key?: string;
}

async function prepareTurn(c: Ctx, inp: TurnInput): Promise<Prepared> {
	const { tenant: t, thread } = inp;
	const text = inp.userText.trim();
	if (!text) throw new HttpError(400, 'bad_request', 'The last message must be a non-empty user message');
	const sentiment = await scoreSentiment(c, t, text);
	const meta: TurnMeta = { thread_id: thread.id, citations: [], handoff: false, cached: false, sentiment };

	// Handed-off thread: the bot stays silent; relay the message to the human agents.
	if (thread.status === 'handoff') {
		await addMessages(c.db, thread, [{ role: 'user', content: text, sentiment, external_id: inp.external_id }]);
		await relayCustomerMessage(c, t, thread, text);
		meta.handoff = true;
		return { meta, final: { text: '', model: 'human' } };
	}

	const hadHistory = thread.message_count > 0;
	await addMessages(c.db, thread, [{ role: 'user', content: text, sentiment, external_id: inp.external_id }]);

	const th = t.settings.chat.auto_handoff_sentiment;
	if (th !== null && sentiment !== null && sentiment <= th) {
		await requestHandoff(c, t, thread, `auto: negative sentiment (${sentiment})`);
		meta.handoff = true;
		return { meta, final: { text: t.settings.chat.handoff_message, model: 'handoff' } };
	}

	// Conversation memory: stored thread history, or the client's own history for a fresh thread.
	let convo: ChatMessage[];
	if (hadHistory || !inp.clientHistory?.length) {
		const hist = await recentMessages(c.db, thread.id, t.settings.chat.history_messages + 1);
		convo = hist.map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: m.content }) as ChatMessage);
	} else {
		convo = [...inp.clientHistory.filter((m) => m.role !== 'system').slice(-t.settings.chat.history_messages), { role: 'user', content: text }];
	}

	let hits: SearchHit[] = [];
	try {
		hits = await searchKb(c, t, text);
	} catch (e) {
		c.ec.waitUntil(reportError(c, e, { where: 'rag.search', tenant: t.id }));
	}
	meta.citations = citationsOf(hits);
	const models = await chatChain(c, t, inp.model);
	if (!models.length) throw new HttpError(503, 'no_model', 'No chat model configured for this tenant. Add one in the admin panel (Models).');
	const messages: ChatMessage[] = [{ role: 'system', content: buildSystemPrompt(t, hits) }, ...convo];

	let key: string | undefined;
	if (t.settings.chat.cache_ttl > 0) {
		const settingsHash = await sha256Hex(`${t.settings.chat.system_prompt}|${inp.temperature ?? t.settings.chat.temperature}|${inp.max_tokens ?? t.settings.chat.max_tokens}`);
		key = await cacheKey({ tenant: t.id, kbVersion: t.kb_version, models: models.map((m) => `${m.id}:${m.updated_at}`), messages: convo, settingsHash });
		const hit = await cacheGet(key);
		if (hit) {
			meta.cached = true;
			return { meta, final: { text: hit.content, model: hit.model }, messages, models };
		}
	}
	return { meta, messages, models, key };
}

async function finishTurn(c: Ctx, inp: TurnInput, p: Prepared, text: string, model: string): Promise<number | undefined> {
	if (p.meta.handoff && !text) return undefined;
	if (!text) return undefined;
	const [id] = await addMessages(c.db, inp.thread, [{ role: 'assistant', content: text, citations: p.meta.citations, model: p.meta.cached ? `${model} (cache)` : model, cached: p.meta.cached }]);
	if (p.key && !p.meta.cached && !p.meta.handoff) c.ec.waitUntil(cachePut(p.key, { content: text, model, citations: p.meta.citations }, inp.tenant.settings.chat.cache_ttl).catch(() => {}));
	return id;
}

function usageOf(p: Prepared, text: string) {
	const prompt = estimateTokens((p.messages ?? []).map((m) => m.content).join('\n'));
	const completion = estimateTokens(text);
	return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion };
}

/** Non-streamed turn (provider is still streamed internally and assembled). */
export async function converse(c: Ctx, inp: TurnInput): Promise<TurnResult> {
	const p = await prepareTurn(c, inp);
	if (p.final) {
		const message_id = await finishTurn(c, inp, p, p.final.text, p.final.model);
		return { ...p.meta, text: p.final.text, model: p.final.model, message_id, usage: usageOf(p, p.final.text) };
	}
	const r = await runChain(providerDeps(c), p.models!, { messages: p.messages!, temperature: inp.temperature ?? inp.tenant.settings.chat.temperature, max_tokens: inp.max_tokens ?? inp.tenant.settings.chat.max_tokens }, () => {}, { restartable: true });
	const message_id = await finishTurn(c, inp, p, r.text, r.model.name);
	return { ...p.meta, text: r.text, model: r.model.name, message_id, usage: usageOf(p, r.text) };
}

const enc = new TextEncoder();
const sse = (obj: unknown) => enc.encode(`data: ${JSON.stringify(obj)}\n\n`);

/** Streamed turn: OpenAI-style `chat.completion.chunk` SSE. The first chunk carries thread_id + citations. */
export async function converseStream(c: Ctx, inp: TurnInput): Promise<Response> {
	const p = await prepareTurn(c, inp);
	const id = `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
	const created = Math.floor(Date.now() / 1000);
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
	const w = writable.getWriter();
	const chunk = (model: string, delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) => ({
		id,
		object: 'chat.completion.chunk',
		created,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
		...extra,
	});
	const pump = async () => {
		let model = p.final?.model ?? p.models?.[0]?.name ?? 'unknown';
		let text = '';
		try {
			await w.write(sse(chunk(model, { role: 'assistant', content: '' }, null, { thread_id: p.meta.thread_id, citations: p.meta.citations, handoff: p.meta.handoff, cached: p.meta.cached, sentiment: p.meta.sentiment })));
			if (p.final) {
				text = p.final.text;
				if (text) await w.write(sse(chunk(model, { content: text })));
			} else {
				const r = await runChain(
					providerDeps(c),
					p.models!,
					{ messages: p.messages!, temperature: inp.temperature ?? inp.tenant.settings.chat.temperature, max_tokens: inp.max_tokens ?? inp.tenant.settings.chat.max_tokens },
					async (d) => {
						text += d;
						await w.write(sse(chunk(model, { content: d })));
					},
				);
				model = r.model.name;
			}
			const message_id = await finishTurn(c, inp, p, text, model);
			await w.write(sse(chunk(model, {}, 'stop', { usage: usageOf(p, text), message_id })));
		} catch (e) {
			const msg = e instanceof ProviderError || e instanceof Error ? e.message : String(e);
			c.ec.waitUntil(reportError(c, e, { where: 'rag.stream', tenant: inp.tenant.id }));
			await w.write(sse({ error: { code: 'provider_error', message: msg } })).catch(() => {});
		} finally {
			await w.write(enc.encode('data: [DONE]\n\n')).catch(() => {});
			await w.close().catch(() => {});
		}
	};
	c.ec.waitUntil(pump());
	return new Response(readable, {
		headers: {
			'content-type': 'text/event-stream; charset=utf-8',
			'cache-control': 'no-cache, no-transform',
			'x-sa-thread-id': p.meta.thread_id,
			'x-sa-cache': p.meta.cached ? 'HIT' : 'MISS',
		},
	});
}

/** OpenAI-compatible non-streamed response body. */
export function completionBody(r: TurnResult) {
	return {
		id: `chatcmpl-${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`,
		object: 'chat.completion',
		created: Math.floor(Date.now() / 1000),
		model: r.model,
		choices: [{ index: 0, message: { role: 'assistant', content: r.text }, finish_reason: 'stop' }],
		usage: r.usage,
		thread_id: r.thread_id,
		message_id: r.message_id ?? null,
		citations: r.citations,
		handoff: r.handoff,
		cached: r.cached,
		sentiment: r.sentiment,
	};
}
