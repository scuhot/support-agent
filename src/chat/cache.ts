// Response cache for repeated queries, on the Workers Cache API (free, per-colo). The key covers the tenant,
// its KB version (any KB change invalidates), the model chain and the exact conversation.
import { sha256Hex } from '../util';

export interface CachedAnswer {
	content: string;
	model: string;
	citations: unknown[];
}

const CACHE_HOST = 'https://support-agent-cache.internal';

export async function cacheKey(parts: { tenant: string; kbVersion: number; models: string[]; messages: { role: string; content: string }[]; settingsHash: string }): Promise<string> {
	const norm = parts.messages.map((m) => `${m.role}:${m.content.trim().replace(/\s+/g, ' ').toLowerCase()}`).join('\n');
	const h = await sha256Hex(`${parts.kbVersion}|${parts.models.join(',')}|${parts.settingsHash}|${norm}`);
	return `${CACHE_HOST}/${encodeURIComponent(parts.tenant)}/${h}`;
}

function cacheStore(): Cache | null {
	try {
		return (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default ?? null;
	} catch {
		return null;
	}
}

export async function cacheGet(key: string): Promise<CachedAnswer | null> {
	const c = cacheStore();
	if (!c) return null;
	const r = await c.match(key);
	if (!r) return null;
	try {
		return (await r.json()) as CachedAnswer;
	} catch {
		return null;
	}
}

export async function cachePut(key: string, value: CachedAnswer, ttl: number): Promise<void> {
	const c = cacheStore();
	if (!c || ttl <= 0 || !value.content) return;
	await c.put(key, new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${Math.floor(ttl)}` } }));
}
