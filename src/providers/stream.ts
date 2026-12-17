// Incremental parsers for provider responses: Server-Sent Events, NDJSON, or a single JSON document.

export type StreamFormat = 'sse' | 'ndjson' | 'json';

export function detectFormat(contentType: string | null, hint: 'auto' | StreamFormat = 'auto'): StreamFormat {
	if (hint !== 'auto') return hint;
	const ct = (contentType || '').toLowerCase();
	if (ct.includes('text/event-stream')) return 'sse';
	if (ct.includes('ndjson') || ct.includes('jsonl') || ct.includes('json-seq')) return 'ndjson';
	if (ct.includes('json')) return 'json';
	return 'sse';
}

/** Splits an SSE byte stream into event data payloads (multi-line data joined with \n). Comments/keep-alives ignored. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event: string; data: string }> {
	const reader = body.pipeThrough(new TextDecoderStream()).getReader();
	let buf = '';
	let data: string[] = [];
	let event = 'message';
	const flushLine = function* (line: string): Generator<{ event: string; data: string }> {
		if (line === '') {
			if (data.length) yield { event, data: data.join('\n') };
			data = [];
			event = 'message';
			return;
		}
		if (line.startsWith(':')) return;
		const i = line.indexOf(':');
		const field = i < 0 ? line : line.slice(0, i);
		let value = i < 0 ? '' : line.slice(i + 1);
		if (value.startsWith(' ')) value = value.slice(1);
		if (field === 'data') data.push(value);
		else if (field === 'event') event = value;
	};
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		buf += value;
		let nl: number;
		while ((nl = buf.search(/\r\n|\r|\n/)) >= 0) {
			const line = buf.slice(0, nl);
			buf = buf.slice(nl + (buf[nl] === '\r' && buf[nl + 1] === '\n' ? 2 : 1));
			yield* flushLine(line);
		}
	}
	if (buf) yield* flushLine(buf);
	yield* flushLine('');
}

/** Yields one parsed JSON value per non-empty line. */
export async function* ndjsonEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<unknown> {
	const reader = body.pipeThrough(new TextDecoderStream()).getReader();
	let buf = '';
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		buf += value;
		let nl: number;
		while ((nl = buf.indexOf('\n')) >= 0) {
			const line = buf.slice(0, nl).trim();
			buf = buf.slice(nl + 1);
			if (line) yield JSON.parse(line.replace(/^\x1e/, ''));
		}
	}
	const rest = buf.trim();
	if (rest) yield JSON.parse(rest);
}

/** Reads the body as a stream and returns the whole JSON value. */
export async function readJsonStream(body: ReadableStream<Uint8Array>): Promise<unknown> {
	const reader = body.pipeThrough(new TextDecoderStream()).getReader();
	let s = '';
	for (;;) {
		const { value, done } = await reader.read();
		if (done) break;
		s += value;
	}
	return JSON.parse(s);
}
