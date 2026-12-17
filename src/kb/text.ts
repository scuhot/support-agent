// Text extraction for uploads: plain text, Markdown, HTML and text-based PDFs.

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®', hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' };

export function decodeEntities(s: string): string {
	return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
		if (e[0] === '#') {
			const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
			return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
		}
		return ENTITIES[e.toLowerCase()] ?? m;
	});
}

/** HTML -> readable text: drops script/style/nav chrome, keeps headings/paragraph/list structure as line breaks. */
export function htmlToText(html: string): { text: string; title: string } {
	const title = decodeEntities((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim());
	let s = html.replace(/<!--[\s\S]*?-->/g, ' ');
	s = s.replace(/<(script|style|noscript|svg|template|head|iframe)[\s\S]*?<\/\1>/gi, ' ');
	s = s.replace(/<(h[1-6])[^>]*>([\s\S]*?)<\/\1>/gi, (_, h: string, t: string) => `\n\n${'#'.repeat(Number(h[1]))} ${t}\n\n`);
	s = s.replace(/<li[^>]*>/gi, '\n- ');
	s = s.replace(/<br\s*\/?>/gi, '\n');
	s = s.replace(/<\/(p|div|section|article|li|ul|ol|tr|table|blockquote|pre|header|footer|main|h[1-6])>/gi, '\n\n');
	s = s.replace(/<(td|th)[^>]*>/gi, ' | ');
	s = s.replace(/<[^>]+>/g, ' ');
	s = decodeEntities(s);
	s = s.replace(/[ \t\f\v\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
	return { text: s, title };
}

export function normalizeText(s: string): string {
	return s.replace(/\r\n?/g, '\n').replace(/\u0000/g, '').replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
}

// ---------------------------------------------------------------- PDF (text layer only)
const latin1 = new TextDecoder('latin1');

async function inflate(bytes: Uint8Array): Promise<Uint8Array | null> {
	for (const fmt of ['deflate', 'deflate-raw'] as const) {
		try {
			const ds = new DecompressionStream(fmt);
			const out = await new Response(new Blob([bytes]).stream().pipeThrough(ds)).arrayBuffer();
			return new Uint8Array(out);
		} catch {
			/* try next */
		}
	}
	return null;
}

function pdfString(s: string): string {
	return s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, e: string) => {
		const map: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
		return map[e] ?? String.fromCharCode(parseInt(e, 8));
	});
}
function hexString(h: string): string {
	const clean = h.replace(/\s+/g, '');
	const bytes: number[] = [];
	for (let i = 0; i < clean.length; i += 2) bytes.push(parseInt(clean.slice(i, i + 2).padEnd(2, '0'), 16));
	if (bytes[0] === 0xfe && bytes[1] === 0xff) {
		let s = '';
		for (let i = 2; i + 1 < bytes.length; i += 2) s += String.fromCharCode((bytes[i] << 8) | bytes[i + 1]);
		return s;
	}
	return String.fromCharCode(...bytes);
}

/** Extracts text operators (Tj, TJ, ', ") from one content stream. */
export function textFromContentStream(cs: string): string {
	let out = '';
	const re = /\[((?:[^\]\\]|\\.)*)\]\s*TJ|\(((?:[^()\\]|\\.|\((?:[^()\\]|\\.)*\))*)\)\s*(?:Tj|'|")|<([0-9a-fA-F\s]+)>\s*Tj|(T\*|Td\b|TD\b|ET\b)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(cs))) {
		if (m[1] !== undefined) {
			const parts = m[1].match(/\(((?:[^()\\]|\\.)*)\)|<([0-9a-fA-F\s]+)>|-?\d+(\.\d+)?/g) ?? [];
			for (const p of parts) {
				if (p.startsWith('(')) out += pdfString(p.slice(1, -1));
				else if (p.startsWith('<')) out += hexString(p.slice(1, -1));
				else if (Number(p) < -200) out += ' ';
			}
		} else if (m[2] !== undefined) out += pdfString(m[2]);
		else if (m[3] !== undefined) out += hexString(m[3]);
		else if (m[4] === 'ET') out += '\n';
		else out += m[4] === 'T*' ? '\n' : ' ';
	}
	return out;
}

/**
 * Best-effort text extraction from PDFs with a text layer (FlateDecode or uncompressed streams).
 * Scanned PDFs (images only) yield ''. For complex PDFs, extract text client-side and upload as text.
 */
export async function pdfToText(bytes: Uint8Array, maxStreams = 400): Promise<string> {
	const raw = latin1.decode(bytes);
	const parts: string[] = [];
	const re = /<<([\s\S]*?)>>\s*stream\r?\n/g;
	let m: RegExpExecArray | null;
	let n = 0;
	while ((m = re.exec(raw)) && n++ < maxStreams) {
		// the lazy match can span earlier objects; keep only the dictionary of this stream's object
		const cut = m[1].lastIndexOf(' obj');
		const dict = cut >= 0 ? m[1].slice(cut) : m[1];
		const start = m.index + m[0].length;
		let end = raw.indexOf('endstream', start);
		if (end < 0) break;
		const next = end;
		while (end > start && (raw[end - 1] === '\n' || raw[end - 1] === '\r')) end--; // EOL before endstream is not data
		if (/\/Subtype\s*\/(Image|XML)|\/Type\s*\/(XObject|Metadata|XRef|ObjStm)|\/Length1|\/FontFile/.test(dict)) {
			re.lastIndex = next;
			continue;
		}
		let data = bytes.subarray(start, end);
		if (/\/FlateDecode/.test(dict)) {
			const inflated = await inflate(data);
			if (!inflated) {
				re.lastIndex = next;
				continue;
			}
			data = inflated;
		} else if (/\/Filter/.test(dict)) {
			re.lastIndex = next;
			continue;
		}
		const cs = latin1.decode(data);
		if (/\b(BT|Tj|TJ)\b/.test(cs)) parts.push(textFromContentStream(cs));
		re.lastIndex = next;
	}
	return normalizeText(parts.join('\n').replace(/[ \t]{2,}/g, ' '));
}

export type DocKind = 'text' | 'markdown' | 'html' | 'pdf';
export function kindOf(contentType: string, filename = ''): DocKind {
	const ct = contentType.toLowerCase();
	const f = filename.toLowerCase();
	if (ct.includes('pdf') || f.endsWith('.pdf')) return 'pdf';
	if (ct.includes('html') || /\.html?$/.test(f)) return 'html';
	if (ct.includes('markdown') || /\.(md|markdown|mdx)$/.test(f)) return 'markdown';
	return 'text';
}

export const CONTENT_TYPES: Record<DocKind, string> = { text: 'text/plain', markdown: 'text/markdown', html: 'text/html', pdf: 'application/pdf' };

/** Converts an upload to indexable text. */
export async function extractText(kind: DocKind, data: string | Uint8Array): Promise<{ text: string; title: string }> {
	if (kind === 'pdf') {
		const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
		return { text: await pdfToText(bytes), title: '' };
	}
	const s = typeof data === 'string' ? data : new TextDecoder().decode(data);
	if (kind === 'html') {
		const r = htmlToText(s);
		return { text: normalizeText(r.text), title: r.title };
	}
	const title = kind === 'markdown' ? (s.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? '') : '';
	return { text: normalizeText(s), title };
}
