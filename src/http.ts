export class HttpError extends Error {
	constructor(
		public status: number,
		public code: string,
		message: string,
		public extra: Record<string, unknown> = {},
	) {
		super(message);
	}
}
export const badRequest = (msg: string, code = 'bad_request') => new HttpError(400, code, msg);
export const unauthorized = (msg = 'Missing or invalid credentials') => new HttpError(401, 'unauthorized', msg);
export const forbidden = (msg = 'Forbidden', code = 'forbidden') => new HttpError(403, code, msg);
export const notFound = (msg = 'Not found') => new HttpError(404, 'not_found', msg);
export const conflict = (msg: string, code = 'conflict') => new HttpError(409, code, msg);

export const CORS_HEADERS: Record<string, string> = {
	'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
	'access-control-allow-headers': 'authorization, content-type, x-api-key, x-tenant-id',
	'access-control-expose-headers': 'x-sa-cache, x-sa-thread-id, x-ratelimit-limit, x-ratelimit-remaining, retry-after',
	'access-control-max-age': '86400',
};

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
}

export function errorResponse(e: unknown): Response {
	if (e instanceof HttpError) {
		const headers: Record<string, string> = {};
		if (e.status === 429 && e.extra.retry_after) headers['retry-after'] = String(e.extra.retry_after);
		return json({ error: { code: e.code, message: e.message, ...e.extra } }, e.status, headers);
	}
	const msg = e instanceof Error ? e.message : String(e);
	console.error('unhandled', e);
	return json({ error: { code: 'internal', message: msg } }, 500);
}

export function withCors(res: Response, origin = '*'): Response {
	const r = new Response(res.body, res);
	r.headers.set('access-control-allow-origin', origin);
	if (origin !== '*') r.headers.append('vary', 'Origin');
	for (const [k, v] of Object.entries(CORS_HEADERS)) r.headers.set(k, v);
	return r;
}

export async function readJson<T = Record<string, unknown>>(req: Request): Promise<T> {
	try {
		return (await req.json()) as T;
	} catch {
		throw badRequest('Body must be valid JSON');
	}
}

/** Tiny path matcher: match('/v1/documents/:id', path) -> {id} | null */
export function match(pattern: string, path: string): Record<string, string> | null {
	const a = pattern.split('/');
	const b = path.split('/');
	if (a.length !== b.length) return null;
	const out: Record<string, string> = {};
	for (let i = 0; i < a.length; i++) {
		if (a[i].startsWith(':')) {
			if (!b[i]) return null;
			out[a[i].slice(1)] = decodeURIComponent(b[i]);
		} else if (a[i] !== b[i]) return null;
	}
	return out;
}
