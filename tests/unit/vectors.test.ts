import { describe, expect, it } from 'vitest';
import { cosine, D1VectorStore, fromBlob, PineconeStore, toBlob } from '../../src/kb/vectors';
import { makeD1 } from './helpers';

describe('vector math & storage', () => {
	it('cosine similarity', () => {
		expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
		expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
		expect(cosine([1, 1], [-1, -1])).toBeCloseTo(-1);
		expect(cosine([0, 0], [1, 1])).toBe(0);
	});
	it('Float32 blobs round-trip from every shape D1 may return', () => {
		const b = toBlob([0.5, -1.25, 3]);
		expect([...fromBlob(b)!]).toEqual([0.5, -1.25, 3]);
		expect([...fromBlob(b.buffer)!]).toEqual([0.5, -1.25, 3]);
		expect([...fromBlob([...b])!]).toEqual([0.5, -1.25, 3]);
		expect(fromBlob(null)).toBeNull();
	});
	it('D1 brute-force store ranks current-version chunks only', async () => {
		const db = makeD1();
		await db.prepare("INSERT INTO tenants (id, name, created_at, updated_at) VALUES ('t', 't', 0, 0)").run();
		await db.prepare("INSERT INTO documents (id, tenant_id, title, current_version, created_at, updated_at) VALUES ('d', 't', 'D', 2, 0, 0)").run();
		const ins = (id: string, v: number) => db.prepare("INSERT INTO chunks (id, tenant_id, document_id, version, idx, content, state, created_at) VALUES (?, 't', 'd', ?, 0, 'x', 'indexed', 0)").bind(id, v).run();
		await ins('a', 2);
		await ins('b', 2);
		await ins('old', 1);
		const s = new D1VectorStore(db, 't');
		await s.upsert([
			{ id: 'a', values: [1, 0, 0] },
			{ id: 'b', values: [0.6, 0.8, 0] },
			{ id: 'old', values: [1, 0, 0] },
		]);
		const m = await s.query([1, 0, 0], 5);
		expect(m.map((x) => x.id)).toEqual(['a', 'b']);
		expect(m[0].score).toBeCloseTo(1);
		expect(m[1].score).toBeCloseTo(0.6);
	});
	it('Pinecone store speaks the data-plane REST API', async () => {
		const calls: { url: string; body: any; headers: any }[] = [];
		const f = (async (url: string, init: RequestInit) => {
			calls.push({ url, body: JSON.parse(init.body as string), headers: init.headers });
			if (url.endsWith('/query')) return new Response(JSON.stringify({ matches: [{ id: 'c1', score: 0.9 }] }));
			return new Response('{}');
		}) as unknown as typeof fetch;
		const p = new PineconeStore('idx-123.svc.pinecone.io', 'pk', 'acme', f);
		await p.upsert([{ id: 'c1', values: [1, 2] }]);
		expect(await p.query([1, 2], 3)).toEqual([{ id: 'c1', score: 0.9 }]);
		await p.delete(['c1']);
		expect(calls.map((c) => c.url)).toEqual(['https://idx-123.svc.pinecone.io/vectors/upsert', 'https://idx-123.svc.pinecone.io/query', 'https://idx-123.svc.pinecone.io/vectors/delete']);
		expect(calls[0].body.namespace).toBe('acme');
		expect(calls[1].headers['api-key']).toBe('pk');
	});
});
