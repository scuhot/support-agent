// Admin API client. Auth: Bearer ADMIN_TOKEN from localStorage, or Cloudflare Access (cookie/header added by Access).
const TOKEN_KEY = 'sa.admin.token';

export const getToken = () => localStorage.getItem(TOKEN_KEY) || '';
export const setToken = (t: string) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY));

export class ApiError extends Error {
	constructor(
		public status: number,
		message: string,
	) {
		super(message);
	}
}

export async function api<T = any>(path: string, init: RequestInit & { json?: unknown; raw?: boolean } = {}): Promise<T> {
	const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
	const token = getToken();
	if (token) headers.authorization = `Bearer ${token}`;
	let body = init.body;
	if (init.json !== undefined) {
		headers['content-type'] = 'application/json';
		body = JSON.stringify(init.json);
	}
	const r = await fetch(`/admin/api${path}`, { ...init, headers, body, credentials: 'same-origin' });
	if (init.raw) {
		if (!r.ok) throw new ApiError(r.status, await r.text());
		return r as unknown as T;
	}
	const ct = r.headers.get('content-type') || '';
	const data = ct.includes('json') ? await r.json() : await r.text();
	if (!r.ok) throw new ApiError(r.status, typeof data === 'string' ? data : data?.error?.message || `HTTP ${r.status}`);
	return data as T;
}

export async function download(path: string, fallbackName: string) {
	const r = await api<Response>(path, { raw: true });
	const blob = await r.blob();
	const name = r.headers.get('content-disposition')?.match(/filename="([^"]+)"/)?.[1] || fallbackName;
	const a = document.createElement('a');
	a.href = URL.createObjectURL(blob);
	a.download = name;
	a.click();
	setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export interface Tenant {
	id: string;
	name: string;
	settings: any;
	secrets: Record<string, string>;
	kb_version: number;
	vector_backend?: string;
}
export interface Model {
	id: string;
	type: 'chat' | 'embedding';
	name: string;
	endpoint: string;
	api_key: string;
	model: string;
	format: 'openai-compatible' | 'custom';
	schema: any;
	dimensions: number | null;
	priority: number;
	enabled: boolean;
	params: Record<string, unknown>;
}
