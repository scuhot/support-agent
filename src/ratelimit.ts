// Fixed-window rate limiting stored in D1: one atomic UPSERT ... RETURNING per request.
// (KV is avoided on purpose: the free tier allows only 1,000 KV writes per day.)
import { HttpError } from './http';

export interface RateResult {
	ok: boolean;
	count: number;
	limit: number;
	remaining: number;
	resetSec: number;
}

export async function hitRateLimit(db: D1Database, key: string, limit: number, windowSec = 60, nowMs = Date.now()): Promise<RateResult> {
	const window = Math.floor(nowMs / 1000 / windowSec);
	const row = await db
		.prepare('INSERT INTO rate_limits (key, window, count) VALUES (?, ?, 1) ON CONFLICT (key, window) DO UPDATE SET count = count + 1 RETURNING count')
		.bind(key, window)
		.first<{ count: number }>();
	const count = row?.count ?? 1;
	const resetSec = (window + 1) * windowSec - Math.floor(nowMs / 1000);
	return { ok: count <= limit, count, limit, remaining: Math.max(0, limit - count), resetSec };
}

export async function enforceRateLimit(db: D1Database, key: string, limit: number, windowSec = 60): Promise<RateResult> {
	const r = await hitRateLimit(db, key, limit, windowSec);
	if (!r.ok) throw new HttpError(429, 'rate_limited', `Rate limit exceeded (${limit} requests per ${windowSec}s)`, { retry_after: r.resetSec });
	return r;
}

/** Deletes windows older than `keepWindows` (run from cron). */
export async function pruneRateLimits(db: D1Database, windowSec = 60, keepWindows = 2, nowMs = Date.now()) {
	const cutoff = Math.floor(nowMs / 1000 / windowSec) - keepWindows;
	return db.prepare('DELETE FROM rate_limits WHERE window < ?').bind(cutoff).run();
}
