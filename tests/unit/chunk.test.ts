import { describe, expect, it } from 'vitest';
import { chunkText } from '../../src/kb/chunk';

const para = (n: number, w = 'lorem') => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ') + '.';

describe('chunkText', () => {
	it('returns [] for empty input and one chunk for short text', () => {
		expect(chunkText('   ')).toEqual([]);
		expect(chunkText('Hello world.', 1000, 200)).toEqual(['Hello world.']);
	});
	it('never exceeds chunk_size and covers all content', () => {
		const text = Array.from({ length: 30 }, (_, i) => para(40, `p${i}w`)).join('\n\n');
		const chunks = chunkText(text, 500, 100);
		expect(chunks.length).toBeGreaterThan(5);
		for (const c of chunks) expect(c.length).toBeLessThanOrEqual(500);
		for (let i = 0; i < 30; i++) expect(chunks.some((c) => c.includes(`p${i}w0`))).toBe(true);
	});
	it('adds overlap from the previous chunk', () => {
		const text = Array.from({ length: 10 }, (_, i) => para(30, `s${i}x`)).join('\n\n');
		const chunks = chunkText(text, 400, 120);
		for (let i = 1; i < chunks.length; i++) {
			const prevTail = chunks[i - 1].slice(-60).split(/\s+/).filter(Boolean).slice(-2).join(' ');
			expect(chunks[i]).toContain(prevTail);
		}
	});
	it('zero overlap gives disjoint chunks', () => {
		const text = Array.from({ length: 8 }, (_, i) => para(30, `z${i}y`)).join('\n\n');
		const chunks = chunkText(text, 300, 0);
		expect(chunks.join(' ').match(/z0y0\b/g)?.length).toBe(1);
	});
	it('splits CJK text on full-width punctuation', () => {
		const zh = '我們提供三十天退貨服務。商品須保持完整包裝。退款會在七個工作天內退回原付款方式！如有問題請聯絡客服。'.repeat(20);
		const chunks = chunkText(zh, 120, 20);
		expect(chunks.length).toBeGreaterThan(5);
		for (const c of chunks) expect(c.length).toBeLessThanOrEqual(120);
		expect(chunks[0].endsWith('。') || chunks[0].endsWith('！')).toBe(true);
	});
	it('hard-splits a giant word-less block', () => {
		const chunks = chunkText('x'.repeat(2500), 1000, 0);
		expect(chunks.length).toBe(3);
	});
});
