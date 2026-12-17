// Semantic search with relevance scoring: embed query -> vector store -> threshold -> top N context documents.
import type { Ctx } from '../env';
import { listModels, type Tenant } from '../db';
import { embedWithFallback } from '../providers/embed';
import { providerDeps } from '../providers/deps';
import { vectorStore } from './vectors';

export interface SearchHit {
	chunk_id: string;
	document_id: string;
	title: string;
	source: string;
	content: string;
	score: number;
}

export async function searchKb(c: Ctx, t: Tenant, query: string, opts: { threshold?: number; limit?: number } = {}): Promise<SearchHit[]> {
	const q = query.trim().slice(0, 4000);
	if (!q) return [];
	const has = await c.db.prepare("SELECT 1 FROM chunks WHERE tenant_id = ? AND state = 'indexed' LIMIT 1").bind(t.id).first();
	if (!has) return []; // empty KB: skip the embedding subrequest entirely
	const models = await listModels(c.db, t.id, 'embedding', true);
	if (!models.length) return [];
	const kb = t.settings.knowledge_base;
	const limit = opts.limit ?? kb.max_context_documents;
	const threshold = opts.threshold ?? kb.similarity_threshold;
	const { vectors } = await embedWithFallback(providerDeps(c), models, [q]);
	const store = await vectorStore(c, t);
	const matches = await store.query(vectors[0], Math.max(limit * 3, 10));
	const good = matches.filter((m) => m.score >= threshold);
	if (!good.length) return [];
	const ids = good.map((m) => m.id);
	const rows = await c.db
		.prepare(
			`SELECT c.id, c.document_id, c.content, d.title, d.source FROM chunks c JOIN documents d ON d.id = c.document_id AND d.current_version = c.version
			 WHERE c.tenant_id = ? AND c.id IN (${ids.map(() => '?').join(',')})`,
		)
		.bind(t.id, ...ids)
		.all<{ id: string; document_id: string; content: string; title: string; source: string }>();
	const byId = new Map(rows.results.map((r) => [r.id, r]));
	const seen = new Set<string>();
	const hits: SearchHit[] = [];
	for (const m of good) {
		const r = byId.get(m.id);
		if (!r) continue; // stale vector (old version / deleted doc)
		const sig = r.content.slice(0, 200);
		if (seen.has(sig)) continue;
		seen.add(sig);
		hits.push({ chunk_id: r.id, document_id: r.document_id, title: r.title, source: r.source, content: r.content, score: Math.round(m.score * 10000) / 10000 });
		if (hits.length >= limit) break;
	}
	return hits;
}
