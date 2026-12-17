// Knowledge base: documents with version history in R2 + D1, chunking, batched embedding and indexing.
// Indexing is incremental: an upload embeds as many chunks as the subrequest budget allows inline; the cron
// trigger (every minute) finishes the rest. This keeps every invocation inside the free-plan limits.
import type { Ctx } from '../env';
import { BudgetError } from '../env';
import { bumpKbVersion, listModels, type Tenant, getTenant } from '../db';
import { badRequest, notFound, HttpError } from '../http';
import { embedBatchSize, embedWithFallback } from '../providers/embed';
import { providerDeps } from '../providers/deps';
import { now, sha256Hex, uid } from '../util';
import { chunkText } from './chunk';
import { CONTENT_TYPES, extractText, kindOf, type DocKind } from './text';
import { vectorStore, resolveBackend } from './vectors';

export const MAX_TEXT_BYTES = 2_000_000;

export interface DocumentRow {
	id: string;
	tenant_id: string;
	title: string;
	source: string;
	content_type: string;
	current_version: number;
	status: 'pending' | 'indexing' | 'ready' | 'error';
	chunk_count: number;
	error: string | null;
	created_at: number;
	updated_at: number;
}

export interface UploadInput {
	id?: string; // update an existing document (creates a new version)
	title?: string;
	content: string | Uint8Array;
	content_type?: string;
	filename?: string;
	source?: string;
	note?: string;
}

const r2Key = (t: string, d: string, v: number) => `t/${t}/docs/${d}/v${v}`;

export async function getDocument(db: D1Database, tenantId: string, id: string): Promise<DocumentRow> {
	const d = await db.prepare('SELECT * FROM documents WHERE id = ? AND tenant_id = ?').bind(id, tenantId).first<DocumentRow>();
	if (!d) throw notFound('Document not found');
	return d;
}

export async function listDocuments(db: D1Database, tenantId: string, opts: { limit?: number; offset?: number; q?: string } = {}) {
	const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
	const args: unknown[] = [tenantId];
	let where = 'tenant_id = ?';
	if (opts.q) (where += ' AND title LIKE ?'), args.push(`%${opts.q}%`);
	const [rows, count] = await db.batch([
		db.prepare(`SELECT * FROM documents WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`).bind(...args, limit, opts.offset ?? 0),
		db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE ${where}`).bind(...args),
	]);
	return { data: rows.results as unknown as DocumentRow[], total: (count.results[0] as { n: number }).n };
}

export async function listVersions(db: D1Database, tenantId: string, docId: string) {
	await getDocument(db, tenantId, docId);
	const r = await db.prepare('SELECT version, content_hash, size, title, note, created_at FROM document_versions WHERE document_id = ? ORDER BY version DESC').bind(docId).all();
	return r.results;
}

/** Creates a document or a new version of one. Unchanged content is a no-op. */
export async function upsertDocument(c: Ctx, t: Tenant, input: UploadInput): Promise<{ document: DocumentRow; version: number; unchanged: boolean; indexed: number; pending: number }> {
	const kind: DocKind = kindOf(input.content_type ?? '', input.filename ?? '');
	const raw = input.content;
	const rawSize = typeof raw === 'string' ? new TextEncoder().encode(raw).length : raw.byteLength;
	if (!rawSize) throw badRequest('Document content is empty');
	if (rawSize > 10 * MAX_TEXT_BYTES) throw new HttpError(413, 'too_large', 'Upload too large (20 MB max)');
	const { text, title: detected } = await extractText(kind, raw);
	if (!text) throw badRequest(kind === 'pdf' ? 'No text layer found in this PDF (scanned PDFs need OCR first)' : 'No text found in document', 'empty_text');
	if (new TextEncoder().encode(text).length > MAX_TEXT_BYTES) throw new HttpError(413, 'too_large', 'Extracted text exceeds 2 MB; split the document');

	const title = (input.title || detected || input.filename || text.slice(0, 60).split('\n')[0] || 'Untitled').slice(0, 300);
	const hash = await sha256Hex(text);
	let doc: DocumentRow | null = null;
	if (input.id) doc = await getDocument(c.db, t.id, input.id);

	if (doc) {
		const cur = await c.db.prepare('SELECT content_hash, title FROM document_versions WHERE document_id = ? AND version = ?').bind(doc.id, doc.current_version).first<{ content_hash: string; title: string }>();
		if (cur && cur.content_hash === hash && (cur.title === title || !input.title)) return { document: doc, version: doc.current_version, unchanged: true, indexed: 0, pending: 0 };
	} else {
		const n = await c.db.prepare('SELECT COUNT(*) AS n FROM documents WHERE tenant_id = ?').bind(t.id).first<{ n: number }>();
		if ((n?.n ?? 0) >= t.settings.knowledge_base.max_documents)
			throw new HttpError(403, 'kb_limit', `Knowledge base document limit reached (${t.settings.knowledge_base.max_documents}). Delete documents or raise knowledge_base.max_documents.`);
	}

	const chunks = chunkText(text, t.settings.knowledge_base.chunk_size, t.settings.knowledge_base.chunk_overlap);
	const total = await c.db.prepare('SELECT COUNT(*) AS n FROM chunks WHERE tenant_id = ? AND document_id != ?').bind(t.id, doc?.id ?? '').first<{ n: number }>();
	if ((total?.n ?? 0) + chunks.length > t.settings.knowledge_base.max_chunks)
		throw new HttpError(403, 'kb_limit', `Chunk limit reached (${t.settings.knowledge_base.max_chunks} vectors). Increase knowledge_base.max_chunks or the chunk size.`);

	const id = doc?.id ?? uid('doc_');
	const version = (doc?.current_version ?? 0) + 1;
	const key = r2Key(t.id, id, version);
	await c.env.DOCS.put(`${key}.txt`, text, { httpMetadata: { contentType: 'text/plain; charset=utf-8' }, customMetadata: { title, kind } });
	if (kind === 'pdf' || kind === 'html') await c.env.DOCS.put(`${key}.orig`, raw, { httpMetadata: { contentType: input.content_type || CONTENT_TYPES[kind] } });

	const ts = now();
	const stmts: D1PreparedStatement[] = [];
	if (doc) {
		stmts.push(
			c.db.prepare("UPDATE documents SET title = ?, source = ?, content_type = ?, current_version = ?, status = 'indexing', chunk_count = ?, error = NULL, updated_at = ? WHERE id = ?").bind(title, input.source ?? doc.source, CONTENT_TYPES[kind], version, chunks.length, ts, id),
		);
	} else {
		stmts.push(
			c.db.prepare("INSERT INTO documents (id, tenant_id, title, source, content_type, current_version, status, chunk_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'indexing', ?, ?, ?)").bind(id, t.id, title, input.source ?? '', CONTENT_TYPES[kind], version, chunks.length, ts, ts),
		);
	}
	stmts.push(c.db.prepare('INSERT INTO document_versions (id, document_id, tenant_id, version, r2_key, content_hash, size, title, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(uid('ver_'), id, t.id, version, key, hash, text.length, title, (input.note ?? '').slice(0, 500), ts));
	await c.db.batch(stmts);
	await replaceChunks(c, t, id, version, chunks);
	const r = await processPending(c, { tenantId: t.id, documentId: id });
	return { document: await getDocument(c.db, t.id, id), version, unchanged: false, indexed: r.indexed, pending: r.pending };
}

/** Removes every chunk/vector of a document and inserts fresh pending chunks for `version`. */
async function replaceChunks(c: Ctx, t: Tenant, docId: string, version: number, chunks: string[]): Promise<void> {
	await removeVectors(c, t, docId);
	const ts = now();
	const stmts = [c.db.prepare('DELETE FROM chunks WHERE document_id = ?').bind(docId)];
	chunks.forEach((content, idx) => stmts.push(c.db.prepare("INSERT INTO chunks (id, tenant_id, document_id, version, idx, content, state, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)").bind(`${docId}:${version}:${idx}`, t.id, docId, version, idx, content, ts)));
	for (let i = 0; i < stmts.length; i += 100) await c.db.batch(stmts.slice(i, i + 100));
	await c.db.prepare("UPDATE documents SET chunk_count = ?, status = 'indexing', error = NULL, updated_at = ? WHERE id = ?").bind(chunks.length, ts, docId).run();
	await bumpKbVersion(c.db, t.id);
}

async function removeVectors(c: Ctx, t: Tenant, docId: string): Promise<void> {
	if (resolveBackend(c, t) === 'd1') return;
	const ids = await c.db.prepare('SELECT id FROM chunks WHERE document_id = ? AND state = ?').bind(docId, 'indexed').all<{ id: string }>();
	if (!ids.results.length) return;
	const store = await vectorStore(c, t);
	await store.delete(ids.results.map((r) => r.id));
}

async function loadVersionText(c: Ctx, t: Tenant, docId: string, version: number): Promise<{ text: string; title: string }> {
	const v = await c.db.prepare('SELECT r2_key, title FROM document_versions WHERE document_id = ? AND version = ? AND tenant_id = ?').bind(docId, version, t.id).first<{ r2_key: string; title: string }>();
	if (!v) throw notFound(`Version ${version} not found`);
	const obj = await c.env.DOCS.get(`${v.r2_key}.txt`);
	if (!obj) throw notFound(`Stored text for version ${version} is missing in R2`);
	return { text: await obj.text(), title: v.title };
}

/** Re-chunks and re-embeds the current version (after chunk-setting or embedding-model changes). */
export async function reindexDocument(c: Ctx, t: Tenant, docId: string) {
	const doc = await getDocument(c.db, t.id, docId);
	const { text } = await loadVersionText(c, t, docId, doc.current_version);
	await replaceChunks(c, t, docId, doc.current_version, chunkText(text, t.settings.knowledge_base.chunk_size, t.settings.knowledge_base.chunk_overlap));
	const r = await processPending(c, { tenantId: t.id, documentId: docId });
	return { document: await getDocument(c.db, t.id, docId), ...r };
}

/** Re-indexes every document of a tenant (only queues; the cron trigger embeds). */
export async function reindexTenant(c: Ctx, t: Tenant) {
	const docs = await c.db.prepare('SELECT id FROM documents WHERE tenant_id = ?').bind(t.id).all<{ id: string }>();
	let queued = 0;
	for (const d of docs.results) {
		const doc = await getDocument(c.db, t.id, d.id);
		const { text } = await loadVersionText(c, t, d.id, doc.current_version);
		const chunks = chunkText(text, t.settings.knowledge_base.chunk_size, t.settings.knowledge_base.chunk_overlap);
		await replaceChunks(c, t, d.id, doc.current_version, chunks);
		queued += chunks.length;
	}
	const r = await processPending(c, { tenantId: t.id });
	return { documents: docs.results.length, queued, ...r };
}

/** Rollback = copy an old version forward as a new version (history stays linear and auditable). */
export async function rollbackDocument(c: Ctx, t: Tenant, docId: string, version: number) {
	const doc = await getDocument(c.db, t.id, docId);
	if (version === doc.current_version) throw badRequest(`Version ${version} is already current`);
	const { text, title } = await loadVersionText(c, t, docId, version);
	const res = await upsertDocument(c, t, { id: docId, title, content: text, content_type: 'text/plain', note: `rollback to v${version}` });
	return res;
}

export async function deleteDocument(c: Ctx, t: Tenant, docId: string): Promise<void> {
	await getDocument(c.db, t.id, docId);
	await removeVectors(c, t, docId);
	const listed = await c.env.DOCS.list({ prefix: `t/${t.id}/docs/${docId}/` });
	if (listed.objects.length) await c.env.DOCS.delete(listed.objects.map((o) => o.key));
	await c.db.batch([
		c.db.prepare('DELETE FROM chunks WHERE document_id = ?').bind(docId),
		c.db.prepare('DELETE FROM document_versions WHERE document_id = ?').bind(docId),
		c.db.prepare('DELETE FROM documents WHERE id = ? AND tenant_id = ?').bind(docId, t.id),
	]);
	await bumpKbVersion(c.db, t.id);
}

/**
 * Embeds pending chunks in batches while the subrequest budget lasts. Returns counts.
 * Called inline after uploads and from the cron trigger.
 */
export async function processPending(c: Ctx, opts: { tenantId?: string; documentId?: string; reserve?: number } = {}): Promise<{ indexed: number; pending: number; errors: string[] }> {
	const reserve = opts.reserve ?? 4; // keep a few subrequests for the rest of the request
	let indexed = 0;
	const errors: string[] = [];
	const tenants = opts.tenantId
		? [opts.tenantId]
		: (await c.db.prepare("SELECT DISTINCT tenant_id FROM chunks WHERE state = 'pending' LIMIT 20").all<{ tenant_id: string }>()).results.map((r) => r.tenant_id);
	for (const tid of tenants) {
		const t = await getTenant(c.db, tid);
		if (!t) continue;
		const models = await listModels(c.db, tid, 'embedding', true);
		if (!models.length) {
			errors.push(`${tid}: no embedding model configured`);
			continue;
		}
		const batch = embedBatchSize(models[0]);
		const store = await vectorStore(c, t);
		while (c.budget.left() > reserve + (store.kind === 'd1' ? 0 : 1)) {
			let sql = "SELECT c.id, c.content, c.document_id, d.title FROM chunks c JOIN documents d ON d.id = c.document_id WHERE c.tenant_id = ? AND c.state = 'pending'";
			const args: unknown[] = [tid];
			if (opts.documentId) (sql += ' AND c.document_id = ?'), args.push(opts.documentId);
			sql += ' ORDER BY c.created_at, c.idx LIMIT ?';
			const rows = (await c.db.prepare(sql).bind(...args, batch).all<{ id: string; content: string; document_id: string; title: string }>()).results;
			if (!rows.length) break;
			try {
				const { vectors } = await embedWithFallback(providerDeps(c), models, rows.map((r) => `${r.title}\n\n${r.content}`));
				await store.upsert(rows.map((r, i) => ({ id: r.id, values: vectors[i], metadata: { doc: r.document_id } })));
				const stmts = rows.map((r, i) => c.db.prepare("UPDATE chunks SET state = 'indexed', dims = ? WHERE id = ?").bind(vectors[i].length, r.id));
				for (let i = 0; i < stmts.length; i += 100) await c.db.batch(stmts.slice(i, i + 100));
				indexed += rows.length;
			} catch (e) {
				if (e instanceof BudgetError) break;
				const msg = (e as Error).message.slice(0, 500);
				errors.push(msg);
				const docs = [...new Set(rows.map((r) => r.document_id))];
				await c.db.batch([
					...rows.map((r) => c.db.prepare("UPDATE chunks SET state = 'error' WHERE id = ?").bind(r.id)),
					...docs.map((d) => c.db.prepare("UPDATE documents SET status = 'error', error = ?, updated_at = ? WHERE id = ?").bind(msg, now(), d)),
				]);
				break;
			}
		}
		await finalizeDocuments(c.db, tid);
	}
	const left = await c.db
		.prepare(`SELECT COUNT(*) AS n FROM chunks WHERE state = 'pending'${opts.tenantId ? ' AND tenant_id = ?' : ''}${opts.documentId ? ' AND document_id = ?' : ''}`)
		.bind(...[opts.tenantId, opts.documentId].filter(Boolean))
		.first<{ n: number }>();
	return { indexed, pending: left?.n ?? 0, errors };
}

/** Marks documents ready once none of their chunks are pending. */
async function finalizeDocuments(db: D1Database, tenantId: string) {
	await db
		.prepare(
			`UPDATE documents SET status = 'ready', error = NULL, updated_at = ? WHERE tenant_id = ? AND status = 'indexing'
			 AND NOT EXISTS (SELECT 1 FROM chunks c WHERE c.document_id = documents.id AND c.state IN ('pending', 'error'))`,
		)
		.bind(now(), tenantId)
		.run();
}

/** Retries chunks that errored (e.g. after fixing the embedding model). */
export async function retryErrored(db: D1Database, tenantId: string) {
	await db.batch([
		db.prepare("UPDATE chunks SET state = 'pending' WHERE tenant_id = ? AND state = 'error'").bind(tenantId),
		db.prepare("UPDATE documents SET status = 'indexing', error = NULL WHERE tenant_id = ? AND status = 'error'").bind(tenantId),
	]);
}
