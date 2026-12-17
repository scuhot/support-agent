// Tenant settings: defaults + normalisation. Matches (and extends) the YAML config schema in the spec.
import { clamp, deepMerge, isObj } from './util';

export interface KnowledgeBaseSettings {
	chunk_size: number;
	chunk_overlap: number;
	similarity_threshold: number;
	max_context_documents: number;
	/** Cost guard: max live documents per tenant. */
	max_documents: number;
	/** Cost guard: max chunks (= vectors) per tenant. Vectorize free tier stores 5M dimensions in total. */
	max_chunks: number;
}
export interface WidgetSettings {
	position: 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';
	primary_color: string;
	logo_url: string;
	welcome_message: string;
	title: string;
	theme: 'light' | 'dark' | 'auto';
	require_consent: boolean;
	handoff_enabled: boolean;
	/** Empty = any origin. Otherwise widget-scoped keys only work from these origins. */
	allowed_origins: string[];
	language: 'auto' | 'en' | 'zh-TW';
}
export interface ChatSettings {
	system_prompt: string;
	temperature: number;
	max_tokens: number;
	history_messages: number;
	/** Response cache TTL in seconds (Cache API). 0 disables. */
	cache_ttl: number;
	sentiment: 'lexicon' | 'llm' | 'off';
	/** Hand off automatically when a user message scores at or below this (e.g. -0.6). null = never. */
	auto_handoff_sentiment: number | null;
	handoff_message: string;
	no_answer_message: string;
}
export interface Settings {
	knowledge_base: KnowledgeBaseSettings;
	widget: WidgetSettings;
	chat: ChatSettings;
	rate_limit: { per_minute: number; widget_per_minute: number };
	vector: { backend: 'auto' | 'vectorize' | 'pinecone' | 'd1'; pinecone_host: string; pinecone_namespace: string };
	slack: { mode: 'off' | 'webhook' | 'bot'; channel: string; answer_mentions: boolean };
	email: { enabled: boolean; addresses: string[]; from_name: string; signature: string };
}

export const SECRET_NAMES = ['slack_webhook_url', 'slack_bot_token', 'slack_signing_secret', 'pinecone_api_key'] as const;
export type SecretName = (typeof SECRET_NAMES)[number];

export const DEFAULT_SETTINGS: Settings = {
	knowledge_base: { chunk_size: 1000, chunk_overlap: 200, similarity_threshold: 0.75, max_context_documents: 5, max_documents: 200, max_chunks: 5000 },
	widget: {
		position: 'bottom-right',
		primary_color: '#3b82f6',
		logo_url: '',
		welcome_message: 'Hi! How can I help you today?',
		title: 'Support',
		theme: 'auto',
		require_consent: true,
		handoff_enabled: true,
		allowed_origins: [],
		language: 'auto',
	},
	chat: {
		system_prompt:
			'You are a friendly, concise customer-support assistant. Answer using the provided knowledge-base context. ' +
			'Cite sources inline as [1], [2] matching the context numbers. If the context does not contain the answer, say so and offer to connect the user with a human agent. ' +
			"Reply in the user's language.",
		temperature: 0.2,
		max_tokens: 800,
		history_messages: 12,
		cache_ttl: 3600,
		sentiment: 'lexicon',
		auto_handoff_sentiment: null,
		handoff_message: "Thanks, I've passed this conversation to our team. A human agent will reply here shortly.",
		no_answer_message: "Sorry, I couldn't generate an answer right now. Please try again or ask for a human agent.",
	},
	rate_limit: { per_minute: 60, widget_per_minute: 20 },
	vector: { backend: 'auto', pinecone_host: '', pinecone_namespace: '' },
	slack: { mode: 'off', channel: '', answer_mentions: true },
	email: { enabled: true, addresses: [], from_name: 'Support', signature: '' },
};

const POSITIONS = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];
const num = (v: unknown, d: number, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? clamp(v, lo, hi) : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? clamp(Number(v), lo, hi) : d);
const oneOf = <T extends string>(v: unknown, list: readonly string[], d: T): T => (typeof v === 'string' && list.includes(v) ? (v as T) : d);
const str = (v: unknown, d: string, max = 4000) => (typeof v === 'string' ? v.slice(0, max) : d);
const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean) : []);

/** Merges a partial settings object over the defaults and clamps every value. Unknown keys are dropped. */
export function normalizeSettings(input: unknown, base: Settings = DEFAULT_SETTINGS): Settings {
	const m = deepMerge(base, isObj(input) ? input : {}) as Settings;
	const kb = m.knowledge_base;
	const chunk_size = num(kb.chunk_size, 1000, 100, 8000);
	return {
		knowledge_base: {
			chunk_size,
			chunk_overlap: num(kb.chunk_overlap, 200, 0, Math.floor(chunk_size / 2)),
			similarity_threshold: num(kb.similarity_threshold, 0.75, -1, 1),
			max_context_documents: num(kb.max_context_documents, 5, 1, 20),
			max_documents: num(kb.max_documents, 200, 1, 100000),
			max_chunks: num(kb.max_chunks, 5000, 1, 1000000),
		},
		widget: {
			position: oneOf(m.widget.position, POSITIONS, 'bottom-right'),
			primary_color: /^#[0-9a-fA-F]{3,8}$/.test(String(m.widget.primary_color)) ? String(m.widget.primary_color) : '#3b82f6',
			logo_url: str(m.widget.logo_url, '', 2000),
			welcome_message: str(m.widget.welcome_message, DEFAULT_SETTINGS.widget.welcome_message, 1000),
			title: str(m.widget.title, 'Support', 100),
			theme: oneOf(m.widget.theme, ['light', 'dark', 'auto'], 'auto'),
			require_consent: bool(m.widget.require_consent, true),
			handoff_enabled: bool(m.widget.handoff_enabled, true),
			allowed_origins: strList(m.widget.allowed_origins).map((o) => o.replace(/\/+$/, '')),
			language: oneOf(m.widget.language, ['auto', 'en', 'zh-TW'], 'auto'),
		},
		chat: {
			system_prompt: str(m.chat.system_prompt, DEFAULT_SETTINGS.chat.system_prompt, 8000),
			temperature: num(m.chat.temperature, 0.2, 0, 2),
			max_tokens: num(m.chat.max_tokens, 800, 16, 32000),
			history_messages: num(m.chat.history_messages, 12, 0, 50),
			cache_ttl: num(m.chat.cache_ttl, 3600, 0, 7 * 86400),
			sentiment: oneOf(m.chat.sentiment, ['lexicon', 'llm', 'off'], 'lexicon'),
			auto_handoff_sentiment: m.chat.auto_handoff_sentiment === null || m.chat.auto_handoff_sentiment === undefined || (m.chat.auto_handoff_sentiment as unknown) === '' ? null : num(m.chat.auto_handoff_sentiment, -0.6, -1, 1),
			handoff_message: str(m.chat.handoff_message, DEFAULT_SETTINGS.chat.handoff_message, 1000),
			no_answer_message: str(m.chat.no_answer_message, DEFAULT_SETTINGS.chat.no_answer_message, 1000),
		},
		rate_limit: { per_minute: num(m.rate_limit.per_minute, 60, 1, 100000), widget_per_minute: num(m.rate_limit.widget_per_minute, 20, 1, 100000) },
		vector: {
			backend: oneOf(m.vector.backend, ['auto', 'vectorize', 'pinecone', 'd1'], 'auto'),
			pinecone_host: str(m.vector.pinecone_host, '', 500).replace(/\/+$/, ''),
			pinecone_namespace: str(m.vector.pinecone_namespace, '', 64),
		},
		slack: { mode: oneOf(m.slack.mode, ['off', 'webhook', 'bot'], 'off'), channel: str(m.slack.channel, '', 100), answer_mentions: bool(m.slack.answer_mentions, true) },
		email: {
			enabled: bool(m.email.enabled, true),
			addresses: strList(m.email.addresses).map((a) => a.toLowerCase()),
			from_name: str(m.email.from_name, 'Support', 100),
			signature: str(m.email.signature, '', 2000),
		},
	};
}
