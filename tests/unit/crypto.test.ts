import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret, maskSecret, MASK, openSecret, sealSecret, updateSecret } from '../../src/crypto';
import { sha256Hex, timingSafeEqual } from '../../src/util';

const env: any = { ENCRYPTION_KEY: 'master-1', OPENAI_LIKE_KEY: 'from-env' };

describe('secrets at rest', () => {
	it('AES-GCM round-trips with a random IV', async () => {
		const a = await encryptSecret('sk-123', 'm');
		const b = await encryptSecret('sk-123', 'm');
		expect(a).not.toBe(b);
		expect(a.startsWith('enc:v1:')).toBe(true);
		expect(a).not.toContain('sk-123');
		expect(await decryptSecret(a, 'm')).toBe('sk-123');
	});
	it('fails with the wrong master key (authenticated encryption)', async () => {
		const a = await encryptSecret('x', 'm1');
		await expect(decryptSecret(a, 'm2')).rejects.toThrow();
	});
	it('keeps ${ENV} references verbatim and resolves them from Worker secrets', async () => {
		expect(await sealSecret(env, '${OPENAI_LIKE_KEY}')).toBe('${OPENAI_LIKE_KEY}');
		expect(await openSecret(env, '${OPENAI_LIKE_KEY}')).toBe('from-env');
		await expect(openSecret(env, '${MISSING_ONE}')).rejects.toThrow(/MISSING_ONE/);
	});
	it('accepts keys of any length/format (no validation)', async () => {
		for (const k of ['a', 'x'.repeat(500), 'key with spaces', '鑰匙']) expect(await openSecret(env, await sealSecret(env, k))).toBe(k);
	});
	it('masks encrypted values, shows env refs, PATCH semantics keep/clear/replace', async () => {
		const stored = await sealSecret(env, 'abc');
		expect(maskSecret(stored)).toBe(MASK);
		expect(maskSecret('${X}')).toBe('${X}');
		expect(maskSecret('')).toBe('');
		expect(await updateSecret(env, stored, undefined)).toBe(stored);
		expect(await updateSecret(env, stored, MASK)).toBe(stored);
		expect(await updateSecret(env, stored, '')).toBe('');
		expect(await openSecret(env, await updateSecret(env, stored, 'new'))).toBe('new');
	});
	it('requires ENCRYPTION_KEY for non-reference secrets', async () => {
		await expect(sealSecret({}, 'plain')).rejects.toThrow(/ENCRYPTION_KEY/);
	});
	it('API keys are hashed with SHA-256 and compared in constant time', async () => {
		expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
		expect(timingSafeEqual('abc', 'abc')).toBe(true);
		expect(timingSafeEqual('abc', 'abd')).toBe(false);
		expect(timingSafeEqual('abc', 'abcd')).toBe(false);
	});
});
