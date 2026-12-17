import { describe, expect, it } from 'vitest';
import { createHmac, generateKeyPairSync, createSign } from 'node:crypto';
import { verifyAccessJwt } from '../../src/auth';
import { verifySlackSignature } from '../../src/slack';

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');

describe('Cloudflare Access JWT', () => {
	const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
	const jwk = { ...(publicKey.export({ format: 'jwk' }) as JsonWebKey), kid: 'k1', alg: 'RS256' };
	const sign = (payload: object, kid = 'k1') => {
		const h = b64u(JSON.stringify({ alg: 'RS256', kid }));
		const p = b64u(JSON.stringify(payload));
		const s = createSign('RSA-SHA256').update(`${h}.${p}`).sign(privateKey);
		return `${h}.${p}.${b64u(s)}`;
	};
	const now = 1_800_000_000;
	const good = { aud: ['aud-tag'], iss: 'https://team.cloudflareaccess.com', email: 'agent@acme.test', exp: now + 600 };
	it('accepts a valid token', async () => {
		const c = await verifyAccessJwt(sign(good), 'team.cloudflareaccess.com', 'aud-tag', { keys: [jwk], nowSec: now });
		expect(c?.email).toBe('agent@acme.test');
	});
	it('rejects wrong audience, expiry, issuer, or tampering', async () => {
		const o = { keys: [jwk], nowSec: now };
		expect(await verifyAccessJwt(sign({ ...good, aud: ['other'] }), 'team.cloudflareaccess.com', 'aud-tag', o)).toBeNull();
		expect(await verifyAccessJwt(sign({ ...good, exp: now - 1 }), 'team.cloudflareaccess.com', 'aud-tag', o)).toBeNull();
		expect(await verifyAccessJwt(sign({ ...good, iss: 'https://evil.example' }), 'team.cloudflareaccess.com', 'aud-tag', o)).toBeNull();
		const t = sign(good).split('.');
		t[1] = b64u(JSON.stringify({ ...good, email: 'x@evil' }));
		expect(await verifyAccessJwt(t.join('.'), 'team.cloudflareaccess.com', 'aud-tag', o)).toBeNull();
	});
});

describe('Slack request signature', () => {
	it('verifies v0 signatures with a replay window', async () => {
		const ts = '1800000000';
		const body = '{"type":"event_callback"}';
		const sig = 'v0=' + createHmac('sha256', 'shh').update(`v0:${ts}:${body}`).digest('hex');
		expect(await verifySlackSignature('shh', ts, body, sig, 1800000010)).toBe(true);
		expect(await verifySlackSignature('shh', ts, body + ' ', sig, 1800000010)).toBe(false);
		expect(await verifySlackSignature('shh', ts, body, sig, 1800001000)).toBe(false);
		expect(await verifySlackSignature('', ts, body, sig, 1800000010)).toBe(false);
	});
});
