// Helpers shared by the public API and the admin API.
import { badRequest } from '../http';
import type { UploadInput } from '../kb/documents';
import { b64decode } from '../util';
import type { ChatMessage } from '../providers/chat';

/** Accepts JSON ({title, content | content_base64, content_type, filename, source, id, note}), multipart (file) or a raw text/PDF body. */
export async function parseUpload(req: Request, url: URL): Promise<UploadInput> {
	const ct = (req.headers.get('content-type') || '').toLowerCase();
	if (ct.includes('application/json')) {
		const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
		if (!b) throw badRequest('Body must be valid JSON');
		let content: string | Uint8Array;
		if (typeof b.content_base64 === 'string') content = b64decode(b.content_base64);
		else if (typeof b.content === 'string') content = b.content;
		else throw badRequest('content (string) or content_base64 is required');
		return {
			id: typeof b.id === 'string' ? b.id : undefined,
			title: typeof b.title === 'string' ? b.title : undefined,
			content,
			content_type: typeof b.content_type === 'string' ? b.content_type : 'text/plain',
			filename: typeof b.filename === 'string' ? b.filename : undefined,
			source: typeof b.source === 'string' ? b.source : undefined,
			note: typeof b.note === 'string' ? b.note : undefined,
		};
	}
	if (ct.includes('multipart/form-data')) {
		const form = await req.formData();
		const file = form.get('file') as unknown as File | string | null;
		if (!file || typeof file === 'string') throw badRequest('multipart upload needs a "file" field');
		const str = (k: string) => (typeof form.get(k) === 'string' ? (form.get(k) as string) : undefined);
		return {
			id: str('id'),
			title: str('title'),
			content: new Uint8Array(await file.arrayBuffer()),
			content_type: file.type || 'application/octet-stream',
			filename: file.name,
			source: str('source'),
			note: str('note'),
		};
	}
	const bytes = new Uint8Array(await req.arrayBuffer());
	return {
		id: url.searchParams.get('id') ?? undefined,
		title: url.searchParams.get('title') ?? undefined,
		content: ct.includes('pdf') ? bytes : new TextDecoder().decode(bytes),
		content_type: ct || 'text/plain',
		filename: url.searchParams.get('filename') ?? undefined,
		source: url.searchParams.get('source') ?? undefined,
	};
}

/** Normalises OpenAI-style messages (string or [{type:'text', text}] content). */
export function parseMessages(raw: unknown): ChatMessage[] {
	if (!Array.isArray(raw) || !raw.length) throw badRequest('messages must be a non-empty array');
	return raw.slice(-100).map((m, i) => {
		if (!m || typeof m !== 'object') throw badRequest(`messages[${i}] must be an object`);
		const role = (m as Record<string, unknown>).role;
		if (role !== 'system' && role !== 'user' && role !== 'assistant') throw badRequest(`messages[${i}].role must be system, user or assistant`);
		const c = (m as Record<string, unknown>).content;
		let content: string;
		if (typeof c === 'string') content = c;
		else if (Array.isArray(c)) content = c.map((p) => (p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string' ? (p as Record<string, string>).text : '')).join('\n');
		else throw badRequest(`messages[${i}].content must be a string`);
		return { role, content: content.slice(0, 32000) };
	});
}

export function lastUser(messages: ChatMessage[]): { text: string; history: ChatMessage[] } {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].role === 'user') return { text: messages[i].content, history: messages.slice(0, i) };
	}
	throw badRequest('messages must contain a user message');
}

export function intParam(url: URL, name: string, d: number): number {
	const v = Number(url.searchParams.get(name));
	return Number.isFinite(v) && url.searchParams.has(name) ? Math.floor(v) : d;
}
