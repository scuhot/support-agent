import { describe, expect, it } from 'vitest';
import { lexiconSentiment, parseLlmSentiment, runningAverage } from '../../src/chat/sentiment';

describe('lexicon sentiment', () => {
	it('scores clear positive and negative English', () => {
		expect(lexiconSentiment('Thanks, this is great and really helpful!').label).toBe('positive');
		expect(lexiconSentiment('This is terrible, the app keeps crashing and I am frustrated.').label).toBe('negative');
	});
	it('handles negation and intensity', () => {
		expect(lexiconSentiment('not good').score).toBeLessThan(0);
		expect(lexiconSentiment('very good').score).toBeGreaterThan(lexiconSentiment('good').score);
		expect(lexiconSentiment('terrible!!!').score).toBeLessThan(lexiconSentiment('terrible').score);
	});
	it('is neutral for factual questions', () => {
		expect(lexiconSentiment('How long does shipping take to Canada?').label).toBe('neutral');
	});
	it('understands 正體中文', () => {
		expect(lexiconSentiment('非常感謝，問題解決了，很滿意').label).toBe('positive');
		expect(lexiconSentiment('東西壞了，等很久又沒人回，很失望，我要退款').label).toBe('negative');
		expect(lexiconSentiment('不滿意').score).toBeLessThan(0);
	});
	it('stays in -1..1', () => {
		const s = lexiconSentiment('awful horrible worst garbage scam useless '.repeat(20)).score;
		expect(s).toBeGreaterThanOrEqual(-1);
		expect(s).toBeLessThan(-0.9);
	});
});

describe('LLM sentiment parsing & aggregation', () => {
	it('parses numbers and labels', () => {
		expect(parseLlmSentiment('-0.7')).toBe(-0.7);
		expect(parseLlmSentiment('{"score": 0.4}')).toBe(0.4);
		expect(parseLlmSentiment('Negative.')).toBe(-0.6);
		expect(parseLlmSentiment('??')).toBeNull();
	});
	it('running average', () => {
		expect(runningAverage(null, 0, 0.5)).toBe(0.5);
		expect(runningAverage(0.5, 1, -0.5)).toBe(0);
	});
});
