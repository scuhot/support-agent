// Authentication: tenant-scoped API keys (hashed) for /v1, and admin auth via ADMIN_TOKEN and/or Cloudflare Access JWT.
import type { Ctx, Env } from './env';
import { findApiKey, getTenant, type ApiKeyRow, type Tenant } from './db';
import { forbidden, HttpError, unauthorized } from './http';
import { b64urlDecode, now, timingSafeEqual } from './util';

export interface ApiAuth {
	tenant: Tenant;
	key: ApiKeyRow;
}

export function bearer(req: Request): string | null {
	const h = req.headers.get('authorization');
	if (h && /^bearer\s+/i.test(h)) return h.replace(/^bearer\s+/i, '').trim();
	return req.headers.get('x-api-key')?.trim() || null;
}

/** Widget-scoped (publishable) keys may only call the conversation endpoints. */
export const WIDGET_ROUTES = new Set(['chat', 'threads', 'handoff']);

export async function authApi(c: Ctx, req: Request, area: string): Promise<ApiAuth> {
	const token = bearer(req);
	if (!token) throw unauthorized('Missing API key (Authorization: Bearer <key> or X-API-Key)');
	const key = await findApiKey(c.db, token);
	if (!key) throw unauthorized('Invalid or revoked API key');
	if (key.scope === 'widget' && !WIDGET_ROUTES.has(area)) throw forbidden('This is a widget (publishable) key; use a secret key for this endpoint', 'scope');
	const tenant = await getTenant(c.db, key.tenant_id);
	if (!tenant) throw unauthorized('Tenant for this key no longer exists');
	const hinted = req.headers.get('x-tenant-id');
	if (hinted && hinted !== tenant.id) throw forbidden('API key does not belong to this tenant', 'tenant_mismatch');
	if (key.scope === 'widget') {
		const origin = req.headers.get('origin');
		const allowed = tenant.settings.widget.allowed_origins;
		if (origin && allowed.length && !allowed.includes(origin.replace(/\/+$/, ''))) throw forbidden(`Origin ${origin} is not allowed for this widget`, 'origin');
	}
	// last_used_at at most once a minute (D1 write budget)
	if (!key.last_used_at || now() - key.last_used_at > 60_000) c.ec.waitUntil(c.db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').bind(now(), key.id).run().catch(() => {}));
	return { tenant, key };
}

// ---------------------------------------------------------------- admin
export interface AdminIdentity {
	via: 'token' | 'access';
	email?: string;
}

export function adminConfigured(env: Env): boolean {
	return !!env.ADMIN_TOKEN || !!(env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD);
}

export async function authAdmin(c: Ctx, req: Request): Promise<AdminIdentity> {
	const env = c.env;
	if (!adminConfigured(env)) throw new HttpError(503, 'admin_not_configured', 'Set the ADMIN_TOKEN secret or ACCESS_TEAM_DOMAIN + ACCESS_AUD vars to use the admin API');
	const token = bearer(req);
	if (env.ADMIN_TOKEN && token && timingSafeEqual(token, env.ADMIN_TOKEN)) return { via: 'token' };
	const jwt = req.headers.get('cf-access-jwt-assertion') || cookie(req, 'CF_Authorization');
	if (jwt && env.ACCESS_TEAM_DOMAIN && env.ACCESS_AUD) {
		const claims = await verifyAccessJwt(jwt, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
		if (claims) return { via: 'access', email: typeof claims.email === 'string' ? claims.email : undefined };
	}
	throw unauthorized('Admin authentication required');
}

function cookie(req: Request, name: string): string | null {
	const h = req.headers.get('cookie');
	if (!h) return null;
	for (const part of h.split(/;\s*/)) {
		const i = part.indexOf('=');
		if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
	}
	return null;
}

// Cloudflare Access JWT (RS256), keys from https://<team>/cdn-cgi/access/certs, cached in isolate memory.
let jwksCache: { domain: string; at: number; keys: JsonWebKey[] } | null = null;

async function accessKeys(domain: string, f: typeof fetch = fetch): Promise<JsonWebKey[]> {
	if (jwksCache && jwksCache.domain === domain && Date.now() - jwksCache.at < 3600_000) return jwksCache.keys;
	const host = domain.replace(/^https?:\/\//, '').replace(/\/+$/, '');
	const r = await f(`https://${host}/cdn-cgi/access/certs`);
	if (!r.ok) throw new Error(`Access certs: HTTP ${r.status}`);
	const j: any = await r.json();
	jwksCache = { domain, at: Date.now(), keys: j.keys ?? [] };
	return jwksCache.keys;
}

export async function verifyAccessJwt(token: string, teamDomain: string, aud: string, opts: { keys?: JsonWebKey[]; nowSec?: number } = {}): Promise<Record<string, unknown> | null> {
	const parts = token.split('.');
	if (parts.length !== 3) return null;
	try {
		const dec = new TextDecoder();
		const header = JSON.parse(dec.decode(b64urlDecode(parts[0])));
		const payload = JSON.parse(dec.decode(b64urlDecode(parts[1])));
		if (header.alg !== 'RS256') return null;
		const keys = opts.keys ?? (await accessKeys(teamDomain));
		const jwk = keys.find((k: any) => k.kid === header.kid) ?? (keys.length === 1 ? keys[0] : undefined);
		if (!jwk) return null;
		const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
		const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecode(parts[2]), new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
		if (!ok) return null;
		const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
		if (typeof payload.exp === 'number' && payload.exp < nowSec) return null;
		if (typeof payload.nbf === 'number' && payload.nbf > nowSec + 60) return null;
		const auds: string[] = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
		if (!auds.includes(aud)) return null;
		const host = teamDomain.replace(/^https?:\/\//, '').replace(/\/+$/, '');
		if (payload.iss && payload.iss !== `https://${host}`) return null;
		return payload;
	} catch {
		return null;
	}
}
