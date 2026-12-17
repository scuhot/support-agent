// Chunking with size/overlap (in characters). Prefers paragraph, then sentence, then word boundaries.
// Sentence splitting understands CJK punctuation (。！？) so 正體中文 documents chunk cleanly.

const SENTENCE = /(?<=[.!?。！？；;])\s+|(?<=[。！？])/;

function splitLong(text: string, size: number): string[] {
	const out: string[] = [];
	const sentences = text.split(SENTENCE).filter((s) => s.length);
	let cur = '';
	for (const s of sentences) {
		if (s.length > size) {
			if (cur) out.push(cur), (cur = '');
			// hard split on words (or characters for scripts without spaces)
			let rest = s;
			while (rest.length > size) {
				let cut = rest.lastIndexOf(' ', size);
				if (cut < size * 0.5) cut = size;
				out.push(rest.slice(0, cut).trim());
				rest = rest.slice(cut).trim();
			}
			cur = rest;
			continue;
		}
		const joined = cur ? `${cur}${/[\u3000-\u9fff\uff00-\uffef]$/.test(cur) ? '' : ' '}${s}` : s;
		if (joined.length > size) out.push(cur), (cur = s);
		else cur = joined;
	}
	if (cur) out.push(cur);
	return out;
}

/** Tail of `s` of about `n` characters, starting at a word boundary when possible. */
function tail(s: string, n: number): string {
	if (n <= 0 || !s) return '';
	if (s.length <= n) return s;
	let t = s.slice(s.length - n);
	const sp = t.indexOf(' ');
	if (sp > 0 && sp < n * 0.3) t = t.slice(sp + 1);
	return t;
}

export function chunkText(text: string, size = 1000, overlap = 200): string[] {
	size = Math.max(50, Math.floor(size));
	overlap = Math.max(0, Math.min(Math.floor(overlap), Math.floor(size / 2)));
	const clean = text.replace(/\r\n?/g, '\n').trim();
	if (!clean) return [];
	const paragraphs = clean
		.split(/\n\s*\n/)
		.map((p) => p.replace(/[ \t]+/g, ' ').trim())
		.filter(Boolean);
	// Pieces no longer than (size - overlap), so a chunk with its overlap prefix stays within `size`.
	const body = Math.max(20, size - overlap);
	const pieces: string[] = [];
	for (const p of paragraphs) (p.length > body ? splitLong(p, body) : [p]).forEach((x) => pieces.push(x));

	const chunks: string[] = [];
	let cur = '';
	for (const piece of pieces) {
		const joined = cur ? `${cur}\n\n${piece}` : piece;
		if (joined.length <= body || !cur) cur = joined;
		else {
			chunks.push(cur);
			cur = piece;
		}
	}
	if (cur) chunks.push(cur);
	if (overlap === 0 || chunks.length < 2) return chunks;
	return chunks.map((c, i) => (i === 0 ? c : `${tail(chunks[i - 1], overlap)}\n${c}`.slice(0, size)));
}
