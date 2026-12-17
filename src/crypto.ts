// Secrets at rest: AES-GCM (256-bit key derived from the ENCRYPTION_KEY Worker secret) or "${ENV_VAR}" references.
import type { Env } from './env';
import { b64decode, b64encode } from './util';

const enc = new TextEncoder();
const dec = new TextDecoder();
const keyCache = new Map<string, Promise<CryptoKey>>();

function aesKey(master: string): Promise<CryptoKey> {
	let k = keyCache.get(master);
	if (!k) {
		k = (async () => {
			const raw = await crypto.subtle.digest('SHA-256', enc.encode('support-agent/secrets/v1:' + master));
			return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
		})();
		keyCache.set(master, k);
	}
	return k;
}

export const ENV_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;
export const isEnvRef = (v: string) => ENV_REF.test(v.trim());
export const MASK = '********';

export async function encryptSecret(plain: string, master: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(master), enc.encode(plain)));
	return `enc:v1:${b64encode(iv)}:${b64encode(ct)}`;
}

export async function decryptSecret(stored: string, master: string): Promise<string> {
	if (!stored.startsWith('enc:v1:')) throw new Error('not an encrypted secret');
	const [, , iv, ct] = stored.split(':');
	const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64decode(iv) }, await aesKey(master), b64decode(ct));
	return dec.decode(pt);
}

function master(env: Env): string {
	const m = env.ENCRYPTION_KEY;
	if (!m) throw new Error('ENCRYPTION_KEY secret is not set (npx wrangler secret put ENCRYPTION_KEY)');
	return m;
}

/**
 * Normalises a secret supplied by an admin for storage. "${VAR}" references are kept verbatim (resolved at call time),
 * everything else is encrypted. No length or format validation on purpose: providers' key formats vary.
 */
export async function sealSecret(env: Env, value: string): Promise<string> {
	if (!value) return '';
	if (isEnvRef(value)) return value.trim();
	return encryptSecret(value, master(env));
}

/** Returns the plaintext for a stored secret ('' when unset). */
export async function openSecret(env: Env, stored: string | null | undefined): Promise<string> {
	if (!stored) return '';
	const ref = stored.trim().match(ENV_REF);
	if (ref) {
		const v = env[ref[1]];
		if (typeof v !== 'string') throw new Error(`Secret reference \${${ref[1]}} is not set on the Worker (npx wrangler secret put ${ref[1]})`);
		return v;
	}
	if (stored.startsWith('enc:v1:')) return decryptSecret(stored, master(env));
	return stored; // legacy/plain value
}

/** What the admin API shows: env references verbatim, encrypted values as a fixed mask. Never any key material. */
export function maskSecret(stored: string | null | undefined): string {
	if (!stored) return '';
	if (isEnvRef(stored)) return stored.trim();
	return MASK;
}

/** Admin PATCH semantics: undefined or the mask keeps the old value, '' clears, anything else replaces. */
export async function updateSecret(env: Env, old: string | null | undefined, incoming: unknown): Promise<string> {
	if (incoming === undefined || incoming === null || incoming === MASK) return old ?? '';
	if (typeof incoming !== 'string') throw new Error('secret must be a string');
	return sealSecret(env, incoming);
}
