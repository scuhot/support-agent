import { describe, expect, it } from 'vitest';
import { detectFormat, ndjsonEvents, sseEvents } from '../../src/providers/stream';

const streamOf = (parts: string[]) =>
	new ReadableStream<Uint8Array>({
		start(c) {
			for (const p of parts) c.enqueue(new TextEncoder().encode(p));
			c.close();
		},
	});
const collect = async <T>(g: AsyncGenerator<T>) => {
	const out: T[] = [];
	for await (const x of g) out.push(x);
	return out;
};

describe('SSE parser', () => {
	it('handles events split across chunks, CRLF, comments, multi-line data and event names', async () => {
		const evs = await collect(sseEvents(streamOf([': keep-alive\r\n\r\nda', 'ta: {"a"', ':1}\r\n\r\nevent: error\ndata: line1\ndata: line2\n\n', 'data: [DONE]\n\n'])));
		expect(evs).toEqual([
			{ event: 'message', data: '{"a":1}' },
			{ event: 'error', data: 'line1\nline2' },
			{ event: 'message', data: '[DONE]' },
		]);
	});
	it('flushes a final event without trailing blank line', async () => {
		expect(await collect(sseEvents(streamOf(['data: x'])))).toEqual([{ event: 'message', data: 'x' }]);
	});
});

describe('NDJSON parser', () => {
	it('parses lines split mid-object', async () => {
		expect(await collect(ndjsonEvents(streamOf(['{"t":"a"}\n{"t"', ':"b"}\n', '{"t":"c"}'])))).toEqual([{ t: 'a' }, { t: 'b' }, { t: 'c' }]);
	});
});

describe('detectFormat', () => {
	it('maps content types and honours hints', () => {
		expect(detectFormat('text/event-stream; charset=utf-8')).toBe('sse');
		expect(detectFormat('application/x-ndjson')).toBe('ndjson');
		expect(detectFormat('application/json')).toBe('json');
		expect(detectFormat('application/json', 'sse')).toBe('sse');
	});
});
