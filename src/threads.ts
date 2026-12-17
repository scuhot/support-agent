// Conversation threads & messages: persistence, history, handoff state, export (JSON/CSV) and stats.
import { badRequest, notFound } from './http';
import { now, safeJson, uid } from './util';
import { runningAverage } from './chat/sentiment';

export type Channel = 'web' | 'email' | 'slack' | 'api';
export interface Thread {
	id: string;
	tenant_id: string;
	channel: Channel;
	user_ref: string;
	subject: string;
	status: 'open' | 'handoff' | 'closed';
	handoff_reason: string | null;
	handoff_at: number | null;
	slack_channel: string | null;
	slack_ts: string | null;
	sentiment: number | null;
	message_count: number;
	metadata: string;
	created_at: number;
	updated_at: number;
}
export interface Message {
	id: number;
	thread_id: string;
	tenant_id: string;
	role: 'user' | 'assistant' | 'agent' | 'system';
	content: string;
	citations: string | null;
	sentiment: number | null;
	model: string | null;
	cached: number;
	external_id: string | null;
	created_at: number;
}

export const CHANNELS: Channel[] = ['web', 'email', 'slack', 'api'];

export async function createThread(db: D1Database, tenantId: string, o: { channel?: string; user_ref?: string; subject?: string; metadata?: unknown } = {}): Promise<Thread> {
	const channel = (CHANNELS.includes(o.channel as Channel) ? o.channel : 'api') as Channel;
	const id = uid('thr_');
	const t = now();
	await db
		.prepare('INSERT INTO threads (id, tenant_id, channel, user_ref, subject, status, metadata, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
		.bind(id, tenantId, channel, String(o.user_ref ?? '').slice(0, 300), String(o.subject ?? '').slice(0, 500), 'open', JSON.stringify(o.metadata ?? {}).slice(0, 4000), t, t)
		.run();
	return (await getThread(db, tenantId, id))!;
}

export async function getThread(db: D1Database, tenantId: string, id: string): Promise<Thread | null> {
	return db.prepare('SELECT * FROM threads WHERE id = ? AND tenant_id = ?').bind(id, tenantId).first<Thread>();
}
export async function mustThread(db: D1Database, tenantId: string, id: string): Promise<Thread> {
	const t = await getThread(db, tenantId, id);
	if (!t) throw notFound('Thread not found');
	return t;
}

export async function listMessages(db: D1Database, threadId: string, opts: { after?: number; limit?: number } = {}): Promise<Message[]> {
	const r = await db
		.prepare('SELECT * FROM messages WHERE thread_id = ? AND id > ? ORDER BY id LIMIT ?')
		.bind(threadId, opts.after ?? 0, Math.min(opts.limit ?? 500, 1000))
		.all<Message>();
	return r.results;
}

/** Last N messages, oldest first (conversation memory for the model). */
export async function recentMessages(db: D1Database, threadId: string, n: number): Promise<Message[]> {
	if (n <= 0) return [];
	const r = await db.prepare("SELECT * FROM messages WHERE thread_id = ? AND role != 'system' ORDER BY id DESC LIMIT ?").bind(threadId, n).all<Message>();
	return r.results.reverse();
}

export interface NewMessage {
	role: Message['role'];
	content: string;
	citations?: unknown[];
	sentiment?: number | null;
	model?: string | null;
	cached?: boolean;
	external_id?: string | null;
}

/** Inserts messages and updates the thread counters/sentiment in one batch. Returns inserted ids. */
export async function addMessages(db: D1Database, thread: Thread, msgs: NewMessage[]): Promise<number[]> {
	if (!msgs.length) return [];
	const t = now();
	let sentiment = thread.sentiment;
	let userCount = (await db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND role = 'user' AND sentiment IS NOT NULL").bind(thread.id).first<{ n: number }>())?.n ?? 0;
	for (const m of msgs) {
		if (m.role === 'user' && typeof m.sentiment === 'number') {
			sentiment = runningAverage(sentiment, userCount, m.sentiment);
			userCount++;
		}
	}
	const stmts = msgs.map((m) =>
		db
			.prepare('INSERT INTO messages (thread_id, tenant_id, role, content, citations, sentiment, model, cached, external_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id')
			.bind(thread.id, thread.tenant_id, m.role, m.content.slice(0, 100_000), m.citations?.length ? JSON.stringify(m.citations) : null, m.sentiment ?? null, m.model ?? null, m.cached ? 1 : 0, m.external_id ?? null, t),
	);
	stmts.push(db.prepare('UPDATE threads SET message_count = message_count + ?, sentiment = ?, updated_at = ? WHERE id = ?').bind(msgs.length, sentiment, t, thread.id));
	const res = await db.batch<{ id: number }>(stmts);
	thread.sentiment = sentiment;
	thread.message_count += msgs.length;
	return res.slice(0, msgs.length).map((r) => r.results[0]?.id ?? 0);
}

export async function setHandoff(db: D1Database, thread: Thread, reason: string, slack?: { channel?: string | null; ts?: string | null }): Promise<void> {
	await db
		.prepare("UPDATE threads SET status = 'handoff', handoff_reason = ?, handoff_at = ?, slack_channel = COALESCE(?, slack_channel), slack_ts = COALESCE(?, slack_ts), updated_at = ? WHERE id = ?")
		.bind(reason.slice(0, 1000), now(), slack?.channel ?? null, slack?.ts ?? null, now(), thread.id)
		.run();
	thread.status = 'handoff';
}

export async function setStatus(db: D1Database, tenantId: string, id: string, status: Thread['status']): Promise<void> {
	if (!['open', 'handoff', 'closed'].includes(status)) throw badRequest('invalid status');
	await db.prepare('UPDATE threads SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?').bind(status, now(), id, tenantId).run();
}

export async function listThreads(db: D1Database, tenantId: string, f: { status?: string; channel?: string; q?: string; limit?: number; offset?: number } = {}) {
	let where = 'tenant_id = ?';
	const args: unknown[] = [tenantId];
	if (f.status) (where += ' AND status = ?'), args.push(f.status);
	if (f.channel) (where += ' AND channel = ?'), args.push(f.channel);
	if (f.q) (where += ' AND (user_ref LIKE ? OR subject LIKE ? OR id IN (SELECT thread_id FROM messages WHERE tenant_id = ? AND content LIKE ?))'), args.push(`%${f.q}%`, `%${f.q}%`, tenantId, `%${f.q}%`);
	const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
	const [rows, count] = await db.batch([
		db.prepare(`SELECT * FROM threads WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`).bind(...args, limit, f.offset ?? 0),
		db.prepare(`SELECT COUNT(*) AS n FROM threads WHERE ${where}`).bind(...args),
	]);
	return { data: rows.results as unknown as Thread[], total: (count.results[0] as { n: number }).n };
}

export function publicMessage(m: Message) {
	return { id: m.id, role: m.role, content: m.content, citations: safeJson(m.citations, []), sentiment: m.sentiment, model: m.model, cached: !!m.cached, created_at: m.created_at };
}
export function publicThread(t: Thread) {
	return { ...t, metadata: safeJson(t.metadata, {}) };
}

// ---------------------------------------------------------------- export
function csvCell(v: unknown): string {
	const s = v === null || v === undefined ? '' : String(v);
	return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function exportConversations(db: D1Database, tenantId: string, opts: { format: 'json' | 'csv'; threadId?: string; since?: number; limit?: number }): Promise<{ body: string; contentType: string; filename: string }> {
	const limit = Math.min(opts.limit ?? 1000, 5000);
	const threads = opts.threadId
		? [await mustThread(db, tenantId, opts.threadId)]
		: (await db.prepare('SELECT * FROM threads WHERE tenant_id = ? AND updated_at >= ? ORDER BY created_at LIMIT ?').bind(tenantId, opts.since ?? 0, limit).all<Thread>()).results;
	const ids = threads.map((t) => t.id);
	const msgs: Message[] = [];
	for (let i = 0; i < ids.length; i += 50) {
		const part = ids.slice(i, i + 50);
		const r = await db.prepare(`SELECT * FROM messages WHERE thread_id IN (${part.map(() => '?').join(',')}) ORDER BY id`).bind(...part).all<Message>();
		msgs.push(...r.results);
	}
	const stamp = new Date().toISOString().slice(0, 10);
	if (opts.format === 'csv') {
		const head = ['thread_id', 'channel', 'user_ref', 'subject', 'thread_status', 'thread_sentiment', 'message_id', 'role', 'content', 'sentiment', 'model', 'created_at'];
		const byId = new Map(threads.map((t) => [t.id, t]));
		const lines = [head.join(',')];
		for (const m of msgs) {
			const t = byId.get(m.thread_id)!;
			lines.push([t.id, t.channel, t.user_ref, t.subject, t.status, t.sentiment, m.id, m.role, m.content, m.sentiment, m.model, new Date(m.created_at).toISOString()].map(csvCell).join(','));
		}
		return { body: '\ufeff' + lines.join('\r\n') + '\r\n', contentType: 'text/csv; charset=utf-8', filename: `conversations-${tenantId}-${stamp}.csv` };
	}
	const grouped = threads.map((t) => ({ ...publicThread(t), messages: msgs.filter((m) => m.thread_id === t.id).map(publicMessage) }));
	return { body: JSON.stringify({ tenant: tenantId, exported_at: new Date().toISOString(), threads: grouped }, null, 2), contentType: 'application/json; charset=utf-8', filename: `conversations-${tenantId}-${stamp}.json` };
}

// ---------------------------------------------------------------- stats
export async function tenantStats(db: D1Database, tenantId: string, days = 14) {
	const since = now() - days * 86400_000;
	const [totals, perDay, byChannel, sentiment, docs, models] = await db.batch([
		db.prepare(
			`SELECT (SELECT COUNT(*) FROM threads WHERE tenant_id = ?1) AS threads,
			        (SELECT COUNT(*) FROM threads WHERE tenant_id = ?1 AND status = 'handoff') AS handoffs_open,
			        (SELECT COUNT(*) FROM threads WHERE tenant_id = ?1 AND handoff_at IS NOT NULL) AS handoffs_total,
			        (SELECT COUNT(*) FROM messages WHERE tenant_id = ?1) AS messages,
			        (SELECT COUNT(*) FROM messages WHERE tenant_id = ?1 AND role = 'assistant' AND created_at >= ?2) AS answers,
			        (SELECT COUNT(*) FROM messages WHERE tenant_id = ?1 AND role = 'assistant' AND cached = 1 AND created_at >= ?2) AS cache_hits,
			        (SELECT AVG(sentiment) FROM messages WHERE tenant_id = ?1 AND role = 'user' AND sentiment IS NOT NULL AND created_at >= ?2) AS avg_sentiment`,
		).bind(tenantId, since),
		db.prepare(
			`SELECT strftime('%Y-%m-%d', created_at / 1000, 'unixepoch') AS day,
			        SUM(role = 'user') AS user_messages, SUM(role = 'assistant') AS answers, SUM(role = 'agent') AS agent_messages,
			        AVG(CASE WHEN role = 'user' THEN sentiment END) AS sentiment
			 FROM messages WHERE tenant_id = ? AND created_at >= ? GROUP BY day ORDER BY day`,
		).bind(tenantId, since),
		db.prepare('SELECT channel, COUNT(*) AS threads FROM threads WHERE tenant_id = ? GROUP BY channel').bind(tenantId),
		db.prepare(
			`SELECT SUM(sentiment >= 0.2) AS positive, SUM(sentiment > -0.2 AND sentiment < 0.2) AS neutral, SUM(sentiment <= -0.2) AS negative
			 FROM messages WHERE tenant_id = ? AND role = 'user' AND sentiment IS NOT NULL AND created_at >= ?`,
		).bind(tenantId, since),
		db.prepare(
			`SELECT COUNT(*) AS documents, COALESCE(SUM(chunk_count), 0) AS chunks,
			        (SELECT COUNT(*) FROM chunks WHERE tenant_id = ?1 AND state = 'pending') AS pending_chunks
			 FROM documents WHERE tenant_id = ?1`,
		).bind(tenantId),
		db.prepare("SELECT model, COUNT(*) AS answers FROM messages WHERE tenant_id = ? AND role = 'assistant' AND created_at >= ? GROUP BY model ORDER BY answers DESC").bind(tenantId, since),
	]);
	return {
		days,
		totals: totals.results[0],
		per_day: perDay.results,
		by_channel: byChannel.results,
		sentiment: sentiment.results[0],
		knowledge_base: docs.results[0],
		by_model: models.results,
	};
}
