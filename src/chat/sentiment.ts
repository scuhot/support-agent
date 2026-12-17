// Cheap lexicon-based sentiment (English + 正體中文), VADER-style normalisation to -1..1. Zero subrequests.

const POS: Record<string, number> = {
	good: 1.9, great: 3.1, excellent: 3.2, amazing: 3.1, awesome: 3.1, love: 3.2, loved: 2.9, like: 1.5, nice: 1.8, thanks: 1.9, thank: 1.5,
	helpful: 2.0, happy: 2.7, glad: 2.0, perfect: 2.7, fantastic: 3.3, wonderful: 3.0, works: 1.2, worked: 1.4, solved: 2.0, fixed: 1.8,
	appreciate: 2.2, appreciated: 2.2, pleased: 2.2, satisfied: 2.0, easy: 1.6, fast: 1.2, quick: 1.2, cool: 1.3, best: 3.0, brilliant: 3.0,
	resolved: 2.0, recommend: 1.8, smooth: 1.5, superb: 3.0, yes: 0.5,
};
const NEG: Record<string, number> = {
	bad: -2.5, terrible: -3.2, awful: -3.1, horrible: -3.2, hate: -3.0, hated: -3.0, worst: -3.3, broken: -2.2, bug: -1.5, error: -1.5,
	fail: -2.2, failed: -2.2, fails: -2.2, failing: -2.2, useless: -2.8, angry: -2.9, annoyed: -2.2, annoying: -2.4, frustrated: -2.7,
	frustrating: -2.7, disappointed: -2.6, disappointing: -2.5, slow: -1.4, problem: -1.5, issue: -1.0, refund: -1.6, cancel: -1.3,
	complaint: -2.2, scam: -3.3, stupid: -2.6, ridiculous: -2.4, unacceptable: -3.0, wrong: -1.9, crash: -2.2, crashed: -2.4, crashes: -2.2,
	never: -0.8, waste: -2.4, poor: -2.1, lost: -1.6, missing: -1.4, confused: -1.4, confusing: -1.6, upset: -2.4, furious: -3.3, sucks: -2.9,
	garbage: -2.9, ripoff: -3.0, delay: -1.4, delayed: -1.6, charged: -1.0, overcharged: -2.6, rude: -2.6, ignored: -2.2, still: -0.4,
};
const ZH: [string, number][] = [
	['非常感謝', 3.0], ['謝謝', 1.9], ['感謝', 2.0], ['太棒', 3.1], ['很好', 2.2], ['不錯', 1.8], ['滿意', 2.2], ['喜歡', 2.0], ['好用', 2.0],
	['解決了', 2.2], ['方便', 1.5], ['讚', 2.5], ['完美', 2.8], ['開心', 2.5], ['推薦', 1.8],
	['不滿意', -2.6], ['不好用', -2.4], ['不能用', -2.4], ['爛', -3.0], ['糟糕', -3.0], ['生氣', -2.9], ['失望', -2.6], ['垃圾', -3.0],
	['退款', -1.6], ['投訴', -2.4], ['客訴', -2.4], ['不滿', -2.4], ['很慢', -1.8], ['壞了', -2.2], ['故障', -2.0], ['錯誤', -1.6],
	['問題', -1.0], ['騙', -3.0], ['離譜', -2.6], ['無法', -1.4], ['取消', -1.3], ['等很久', -2.0], ['氣死', -3.2], ['難用', -2.6],
];
const NEGATORS = new Set(["not", "no", "never", "don't", "dont", "doesn't", "doesnt", "didn't", "didnt", "isn't", "isnt", "wasn't", "wasnt", "can't", "cant", "cannot", "won't", "wont", "nothing", "without", "hardly"]);
const BOOST: Record<string, number> = { very: 0.3, really: 0.3, extremely: 0.5, so: 0.2, super: 0.3, totally: 0.3, absolutely: 0.4, completely: 0.3, incredibly: 0.4, quite: 0.1, slightly: -0.3, somewhat: -0.2 };

export interface Sentiment {
	score: number; // -1..1
	label: 'positive' | 'neutral' | 'negative';
}

export function labelOf(score: number): Sentiment['label'] {
	return score >= 0.2 ? 'positive' : score <= -0.2 ? 'negative' : 'neutral';
}

export function lexiconSentiment(text: string): Sentiment {
	const lower = text.toLowerCase();
	let sum = 0;
	const words = lower.match(/[a-z']+/g) ?? [];
	for (let i = 0; i < words.length; i++) {
		const w = words[i];
		let v = POS[w] ?? NEG[w];
		if (v === undefined) continue;
		const prev = words.slice(Math.max(0, i - 3), i);
		const boost = prev.reduce((a, p) => a + (BOOST[p] ?? 0), 0);
		v = v > 0 ? v + boost : v - boost;
		if (prev.some((p) => NEGATORS.has(p))) v *= -0.74;
		sum += v;
	}
	// CJK: substring matching, longest phrases first, each position counted once
	let rest = text;
	for (const [phrase, v] of [...ZH].sort((a, b) => b[0].length - a[0].length)) {
		let idx: number;
		while ((idx = rest.indexOf(phrase)) >= 0) {
			const before = rest.slice(Math.max(0, idx - 2), idx);
			sum += /不|沒|別|未/.test(before) && v > 0 ? -v * 0.74 : v;
			rest = rest.slice(0, idx) + '\u0000'.repeat(phrase.length) + rest.slice(idx + phrase.length);
		}
	}
	const bangs = Math.min((text.match(/[!！]/g) ?? []).length, 4);
	if (sum !== 0) sum += Math.sign(sum) * bangs * 0.29;
	if (/[A-Z]{4,}/.test(text) && sum < 0) sum -= 0.5; // shouting
	const score = sum / Math.sqrt(sum * sum + 15);
	const rounded = Math.round(score * 1000) / 1000;
	return { score: rounded, label: labelOf(rounded) };
}

/** Parses an LLM sentiment reply ("-0.7", '{"score": 0.4}', "negative") into a score. */
export function parseLlmSentiment(reply: string): number | null {
	const m = reply.match(/-?\d+(\.\d+)?/);
	if (m) {
		const n = Number(m[0]);
		if (Number.isFinite(n) && n >= -1 && n <= 1) return n;
	}
	const l = reply.toLowerCase();
	if (l.includes('negative')) return -0.6;
	if (l.includes('positive')) return 0.6;
	if (l.includes('neutral')) return 0;
	return null;
}

export const SENTIMENT_PROMPT = 'Rate the sentiment of the customer message from -1 (very negative) to 1 (very positive). Reply with only the number.';

/** Running average helper for the thread-level score. */
export function runningAverage(prev: number | null, count: number, next: number): number {
	if (prev === null || count <= 0) return next;
	return Math.round(((prev * count + next) / (count + 1)) * 1000) / 1000;
}
