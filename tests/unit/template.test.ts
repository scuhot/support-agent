import { describe, expect, it } from 'vitest';
import { getPath, renderString, renderTemplate } from '../../src/providers/template';

describe('JSON path', () => {
	const o = { a: { b: [{ c: 1 }, { c: 2 }] }, 'x-y': { z: 'q' }, data: [{ embedding: [1, 2] }, { embedding: [3, 4] }] };
	it('supports dots, indexes, quoted keys, negative index and wildcards', () => {
		expect(getPath(o, '$.a.b[1].c')).toBe(2);
		expect(getPath(o, 'a.b.0.c')).toBe(1);
		expect(getPath(o, "['x-y'].z")).toBe('q');
		expect(getPath(o, 'a.b[-1].c')).toBe(2);
		expect(getPath(o, 'data[*].embedding')).toEqual([[1, 2], [3, 4]]);
		expect(getPath(o, 'nope.x')).toBeUndefined();
	});
});

describe('templates', () => {
	it('keeps raw types for whole placeholders and interpolates inside strings', () => {
		const out = renderTemplate({ model: '{{model}}', msgs: '{{messages}}', t: '{{temperature}}', s: '{{stream}}', note: 'model={{model}} n={{n}}', '{{model}}_k': 1 }, { model: 'm1', messages: [{ role: 'user', content: 'hi' }], temperature: 0.3, stream: true, n: 2 });
		expect(out).toEqual({ model: 'm1', msgs: [{ role: 'user', content: 'hi' }], t: 0.3, s: true, note: 'model=m1 n=2', m1_k: 1 });
	});
	it('renders unknown placeholders as empty / null', () => {
		expect(renderString('a{{x}}b', {})).toBe('ab');
		expect(renderTemplate('{{x}}', {})).toBeNull();
	});
});
