import { describe, expect, it } from 'vitest';
import { enforceRateLimit, hitRateLimit, pruneRateLimits } from '../../src/ratelimit';
import { makeD1 } from './helpers';

describe('D1 rate limiter', () => {
	it('counts per key and window and blocks over the limit', async () => {
		const db = makeD1();
		const t = 1_700_000_000_000;
		const results = [];
		for (let i = 0; i < 4; i++) results.push(await hitRateLimit(db, 'k:1', 3, 60, t));
		expect(results.map((r) => r.count)).toEqual([1, 2, 3, 4]);
		expect(results.map((r) => r.ok)).toEqual([true, true, true, false]);
		expect(results[3].remaining).toBe(0);
		expect((await hitRateLimit(db, 'k:2', 3, 60, t)).count).toBe(1); // other key unaffected
	});
	it('resets in the next window', async () => {
		const db = makeD1();
		const t = 1_700_000_000_000;
		await hitRateLimit(db, 'k', 1, 60, t);
		expect((await hitRateLimit(db, 'k', 1, 60, t)).ok).toBe(false);
		expect((await hitRateLimit(db, 'k', 1, 60, t + 60_000)).ok).toBe(true);
	});
	it('enforceRateLimit throws a 429 with retry_after', async () => {
		const db = makeD1();
		await enforceRateLimit(db, 'x', 1);
		await expect(enforceRateLimit(db, 'x', 1)).rejects.toMatchObject({ status: 429, code: 'rate_limited' });
	});
	it('prunes old windows', async () => {
		const db = makeD1();
		const t = 1_700_000_000_000;
		await hitRateLimit(db, 'old', 5, 60, t - 10 * 60_000);
		await hitRateLimit(db, 'new', 5, 60, t);
		await pruneRateLimits(db, 60, 2, t);
		const rows = (await db.prepare('SELECT key FROM rate_limits').all()).results.map((r: any) => r.key);
		expect(rows).toEqual(['new']);
	});
});
