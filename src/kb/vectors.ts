// Vector store backends: Cloudflare Vectorize, Pinecone (REST), or brute-force cosine in D1 (local dev / small KBs).
import type { Ctx } from '../env';
import type { Tenant } from '../db';
import { tenantSecret } from '../db';

export interface VectorRecord {
	id: string;
	values: number[];
	metadata?: Record<string, string | number>;
}
export interface VectorMatch {
	id: string;
	score: number;
}
export interface VectorStore {
	readonly kind: 'vectorize' | 'pinecone' | 'd1';
	upsert(records: VectorRecord[]): Promise<void>;
	query(vector: number[], topK: number): Promise<VectorMatch[]>;
	delete(ids: string[]): Promise<void>;
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
	let dot = 0,
		na = 0,
		nb = 0;
	const n = Math.min(a.length, b.length);
	for (let i = 0; i < n; i++) {
		dot += a[i] * b[i];
		na += a[i] * a[i];
		nb += b[i] * b[i];
	}
	return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

export function toBlob(v: number[]): Uint8Array {
	return new Uint8Array(new Float32Array(v).buffer);
}
/** D1 may hand BLOBs back as ArrayBuffer, Uint8Array or number[] depending on runtime; accept all. */
export function fromBlob(b: unknown): Float32Array | null {
	if (!b) return null;
	if (b instanceof ArrayBuffer) return new Float32Array(b.slice(0));
	if (ArrayBuffer.isView(b)) {
		const u = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
		return new Float32Array(u.slice().buffer);
	}
	if (Array.isArray(b)) return new Float32Array(Uint8Array.from(b as number[]).buffer);
	return null;
}

/** In-D1 store: vectors live in chunks.embedding; queries scan the tenant's indexed chunks (current versions only). */
export class D1VectorStore implements VectorStore {
	readonly kind = 'd1' as const;
	constructor(
		private db: D1Database,
		private tenantId: string,
	) {}
	async upsert(records: VectorRecord[]): Promise<void> {
		const stmts = records.map((r) => this.db.prepare('UPDATE chunks SET embedding = ?, dims = ? WHERE id = ? AND tenant_id = ?').bind(toBlob(r.values), r.values.length, r.id, this.tenantId));
		for (let i = 0; i < stmts.length; i += 50) await this.db.batch(stmts.slice(i, i + 50));
	}
	async query(vector: number[], topK: number): Promise<VectorMatch[]> {
		const rows = await this.db
			.prepare(
				`SELECT c.id, c.embedding FROM chunks c JOIN documents d ON d.id = c.document_id AND d.current_version = c.version
				 WHERE c.tenant_id = ? AND c.state = 'indexed' AND c.embedding IS NOT NULL`,
			)
			.bind(this.tenantId)
			.all<{ id: string; embedding: unknown }>();
		const q = Float32Array.from(vector);
		const scored: VectorMatch[] = [];
		for (const r of rows.results) {
			const v = fromBlob(r.embedding);
			if (v && v.length === q.length) scored.push({ id: r.id, score: cosine(q, v) });
		}
		scored.sort((a, b) => b.score - a.score);
		return scored.slice(0, topK);
	}
	async delete(): Promise<void> {
		/* vectors are deleted with their chunk rows */
	}
}

/** Cloudflare Vectorize: one index shared by all tenants, isolated by namespace = tenant id. */
export class VectorizeStore implements VectorStore {
	readonly kind = 'vectorize' as const;
	constructor(
		private index: VectorizeIndex,
		private namespace: string,
	) {}
	async upsert(records: VectorRecord[]): Promise<void> {
		for (let i = 0; i < records.length; i += 500) {
			await this.index.upsert(records.slice(i, i + 500).map((r) => ({ id: r.id, values: r.values, namespace: this.namespace, metadata: r.metadata })));
		}
	}
	async query(vector: number[], topK: number): Promise<VectorMatch[]> {
		const r = await this.index.query(vector, { topK: Math.min(topK, 50), namespace: this.namespace, returnValues: false, returnMetadata: 'none' });
		return r.matches.map((m) => ({ id: m.id, score: m.score }));
	}
	async delete(ids: string[]): Promise<void> {
		for (let i = 0; i < ids.length; i += 500) await this.index.deleteByIds(ids.slice(i, i + 500));
	}
}

/** Pinecone data-plane REST API (serverless index host). */
export class PineconeStore implements VectorStore {
	readonly kind = 'pinecone' as const;
	constructor(
		private host: string,
		private apiKey: string,
		private namespace: string,
		private f: typeof fetch = fetch,
		private onRequest: () => void = () => {},
	) {}
	private async call(path: string, body: unknown): Promise<any> {
		this.onRequest();
		const base = /^https?:\/\//.test(this.host) ? this.host : `https://${this.host}`;
		const r = await this.f(`${base}${path}`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'api-key': this.apiKey, 'x-pinecone-api-version': '2025-04' },
			body: JSON.stringify(body),
		});
		if (!r.ok) throw new Error(`Pinecone ${path}: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
		const t = await r.text();
		return t ? JSON.parse(t) : {};
	}
	async upsert(records: VectorRecord[]): Promise<void> {
		for (let i = 0; i < records.length; i += 100) await this.call('/vectors/upsert', { namespace: this.namespace, vectors: records.slice(i, i + 100) });
	}
	async query(vector: number[], topK: number): Promise<VectorMatch[]> {
		const j = await this.call('/query', { namespace: this.namespace, vector, topK, includeValues: false, includeMetadata: false });
		return (j.matches ?? []).map((m: any) => ({ id: m.id, score: m.score }));
	}
	async delete(ids: string[]): Promise<void> {
		for (let i = 0; i < ids.length; i += 1000) await this.call('/vectors/delete', { namespace: this.namespace, ids: ids.slice(i, i + 1000) });
	}
}

export type BackendKind = VectorStore['kind'];

export function resolveBackend(c: Ctx, t: Tenant): BackendKind {
	const b = t.settings.vector.backend;
	if (b === 'pinecone') return 'pinecone';
	if (b === 'd1') return 'd1';
	if (b === 'vectorize') return c.env.VECTORIZE ? 'vectorize' : 'd1';
	return c.env.VECTORIZE ? 'vectorize' : 'd1';
}

export async function vectorStore(c: Ctx, t: Tenant): Promise<VectorStore> {
	const kind = resolveBackend(c, t);
	if (kind === 'vectorize') return new VectorizeStore(c.env.VECTORIZE!, t.id);
	if (kind === 'pinecone') {
		if (!t.settings.vector.pinecone_host) throw new Error('Pinecone backend selected but no index host is configured');
		const key = await tenantSecret(c.env, t, 'pinecone_api_key');
		return new PineconeStore(t.settings.vector.pinecone_host, key, t.settings.vector.pinecone_namespace || t.id, fetch, () => c.budget.take());
	}
	return new D1VectorStore(c.db, t.id);
}
