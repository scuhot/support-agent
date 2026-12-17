// Hand-built RFC 5322 / MIME reply (multipart/alternative, UTF-8, base64) — no dependency needed.
import { b64encode } from './util';

const enc = new TextEncoder();

export function encodeHeaderWord(s: string): string {
	// eslint-disable-next-line no-control-regex
	if (/^[\x20-\x7e]*$/.test(s)) return s;
	// RFC 2047 encoded-words, split so each stays under ~75 chars without breaking UTF-8 sequences
	const words: string[] = [];
	let cur = '';
	for (const ch of s) {
		if (enc.encode(cur + ch).length > 45) words.push(cur), (cur = '');
		cur += ch;
	}
	if (cur) words.push(cur);
	return words.map((w) => `=?UTF-8?B?${b64encode(enc.encode(w))}?=`).join('\r\n ');
}

export function replySubject(subject: string): string {
	const s = (subject || '').trim();
	if (!s) return 'Re: your message';
	return /^(re|aw|回覆|答复)\s*[:：]/i.test(s) ? s : `Re: ${s}`;
}

function wrap76(b64: string): string {
	return b64.replace(/.{1,76}/g, '$&\r\n').trimEnd();
}

export function escapeHtml(s: string): string {
	return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** Minimal Markdown -> HTML for email bodies (paragraphs, bold, links, lists). */
export function textToHtml(text: string): string {
	const blocks = escapeHtml(text).split(/\n{2,}/);
	return blocks
		.map((b) => {
			const inline = (s: string) =>
				s
					.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
					.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2">$1</a>')
					.replace(/(^|\s)(https?:\/\/[^\s<]+)/g, '$1<a href="$2">$2</a>');
			if (/^\s*[-*] /.test(b)) return `<ul>${b.split(/\n/).map((l) => `<li>${inline(l.replace(/^\s*[-*] /, ''))}</li>`).join('')}</ul>`;
			return `<p>${inline(b).replace(/\n/g, '<br>')}</p>`;
		})
		.join('\n');
}

export interface ReplyParts {
	from: string; // bare address
	fromName?: string;
	to: string;
	subject: string;
	inReplyTo?: string | null; // Message-ID of the original, with <>
	references?: string | null;
	text: string;
	messageId: string; // with <>
	date?: Date;
}

export function buildReplyMime(p: ReplyParts): string {
	const boundary = `sa-${crypto.randomUUID()}`;
	const from = p.fromName ? `${encodeHeaderWord(p.fromName.replace(/["\r\n]/g, ''))} <${p.from}>` : p.from;
	const refs = [p.references, p.inReplyTo].filter(Boolean).join(' ').trim();
	const headers = [
		`From: ${from}`,
		`To: ${p.to}`,
		`Subject: ${encodeHeaderWord(replySubject(p.subject))}`,
		`Date: ${(p.date ?? new Date()).toUTCString().replace('GMT', '+0000')}`,
		`Message-ID: ${p.messageId}`,
		...(p.inReplyTo ? [`In-Reply-To: ${p.inReplyTo}`] : []),
		...(refs ? [`References: ${refs}`] : []),
		'MIME-Version: 1.0',
		'Auto-Submitted: auto-replied',
		'X-Auto-Response-Suppress: All',
		'X-Support-Agent: reply',
		`Content-Type: multipart/alternative; boundary="${boundary}"`,
	];
	const html = `<!doctype html><html><body style="font-family:system-ui,-apple-system,Segoe UI,sans-serif;font-size:15px;line-height:1.5">${textToHtml(p.text)}</body></html>`;
	return [
		...headers,
		'',
		`--${boundary}`,
		'Content-Type: text/plain; charset=utf-8',
		'Content-Transfer-Encoding: base64',
		'',
		wrap76(b64encode(enc.encode(p.text))),
		`--${boundary}`,
		'Content-Type: text/html; charset=utf-8',
		'Content-Transfer-Encoding: base64',
		'',
		wrap76(b64encode(enc.encode(html))),
		`--${boundary}--`,
		'',
	].join('\r\n');
}

/** Removes quoted history ("On ... wrote:", "> lines") so only the new message is answered. */
export function stripQuoted(text: string): string {
	const lines = text.replace(/\r\n?/g, '\n').split('\n');
	const out: string[] = [];
	for (const l of lines) {
		if (/^On .{5,200} wrote:\s*$/i.test(l) || /^-{2,}\s*Original Message\s*-{2,}/i.test(l) || /^於 .+寫道[:：]?\s*$/.test(l) || /^From: .+/.test(l) && out.length > 0) break;
		if (/^>/.test(l)) continue;
		out.push(l);
	}
	return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** Mail that must never get an auto-reply (bounces, lists, other robots, ourselves). */
export function isAutomated(from: string, h: Headers): boolean {
	const auto = (h.get('auto-submitted') || '').toLowerCase();
	if (auto && auto !== 'no') return true;
	if (/^(bulk|list|junk)$/i.test((h.get('precedence') || '').trim())) return true;
	if (h.get('list-id') || h.get('list-unsubscribe') || h.get('x-support-agent')) return true;
	if (h.get('x-autoreply') || h.get('x-autorespond')) return true;
	return /^(mailer-daemon|postmaster|no-?reply|do-?not-?reply|bounce)/i.test(from.split('@')[0] || '');
}
