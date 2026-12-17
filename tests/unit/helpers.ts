// Test helpers: a D1-compatible shim over node:sqlite (real SQL, real migrations), an in-memory R2, a fake Ctx,
// and mock provider responses (SSE / NDJSON / JSON).
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { Budget } from '../../src/env';

const norm = (v: unknown) => (v === undefined ? null : typeof v === 'boolean' ? (v ? 1 : 0) : v instanceof ArrayBuffer ? new Uint8Array(v) : v);
const plain = (r: any) => {
	if (!r) return r;
	const o: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(r)) o[k] = v instanceof Uint8Array ? new Uint8Array(v).buffer : v;
	return o;
};

export function makeD1(): any {
	const db = new DatabaseSync(':memory:');
	db.exec('PRAGMA foreign_keys = ON');
	db.exec(readFileSync(new URL('../../migrations/0001_init.sql', import.meta.url), 'utf8'));
	class Stmt {
		constructor(
			public sql: string,
			public args: unknown[] = [],
		) {}
		bind(...a: unknown[]) {
			return new Stmt(this.sql, a.map(norm));
		}
		private returns() {
			return /^\s*(select|with)/i.test(this.sql) || /\breturning\b/i.test(this.sql);
		}
		execSync() {
			const st = db.prepare(this.sql);
			if (this.returns()) return { results: st.all(...(this.args as any[])).map(plain), success: true, meta: {} };
			const info = st.run(...(this.args as any[]));
			return { results: [], success: true, meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
		}
		async first(col?: string) {
			const r = plain(db.prepare(this.sql).get(...(this.args as any[])));
			if (!r) return null;
			return col ? r[col] : r;
		}
		async all() {
			return this.execSync();
		}
		async run() {
			return this.execSync();
		}
	}
	return {
		prepare: (sql: string) => new Stmt(sql),
		batch: async (stmts: Stmt[]) => {
			db.exec('BEGIN');
			try {
				const out = stmts.map((s) => s.execSync());
				db.exec('COMMIT');
				return out;
			} catch (e) {
				db.exec('ROLLBACK');
				throw e;
			}
		},
		raw: db,
	};
}

export function makeR2(): any {
	const m = new Map<string, Uint8Array>();
	return {
		map: m,
		put: async (k: string, v: string | Uint8Array) => void m.set(k, typeof v === 'string' ? new TextEncoder().encode(v) : v),
		get: async (k: string) => (m.has(k) ? { text: async () => new TextDecoder().decode(m.get(k)), arrayBuffer: async () => m.get(k)!.buffer } : null),
		list: async ({ prefix }: { prefix: string }) => ({ objects: [...m.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }),
		delete: async (keys: string | string[]) => void (Array.isArray(keys) ? keys : [keys]).forEach((k) => m.delete(k)),
	};
}

export function makeCtx(extraEnv: Record<string, unknown> = {}): any {
	const DB = makeD1();
	const env = { DB, DOCS: makeR2(), ENCRYPTION_KEY: 'test-master-key', ...extraEnv };
	const pending: Promise<unknown>[] = [];
	return { env, db: DB, budget: new Budget(45), origin: 'http://test', ec: { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} }, pending };
}

export function sseResponse(events: unknown[], { done = true, contentType = 'text/event-stream' } = {}): Response {
	const enc = new TextEncoder();
	const text = events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : '');
	// split into awkward 7-byte pieces to exercise the incremental parser
	const bytes = enc.encode(text);
	const stream = new ReadableStream<Uint8Array>({
		start(c) {
			for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7));
			c.close();
		},
	});
	return new Response(stream, { headers: { 'content-type': contentType } });
}
export const openAiDeltas = (text: string, size = 5) => {
	const out: unknown[] = [];
	for (let i = 0; i < text.length; i += size) out.push({ choices: [{ delta: { content: text.slice(i, i + size) } }] });
	return out;
};

/** Deterministic bag-of-words embedding: similar texts -> similar vectors. */
export function fakeEmbed(text: string, dims = 64): number[] {
	const v = new Array(dims).fill(0);
	for (const w of text.toLowerCase().match(/[a-z0-9\u4e00-\u9fff]+/g) ?? []) {
		let h = 2166136261;
		for (const ch of w) h = Math.imul(h ^ ch.codePointAt(0)!, 16777619);
		v[Math.abs(h) % dims] += 1;
	}
	const n = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1;
	return v.map((x) => x / n);
}
