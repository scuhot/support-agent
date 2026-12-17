// Cloudflare Email Routing handler: query the KB with the message text, answer with the configured chat model,
// reply to the sender with "Re: <subject>" via message.reply(), and log everything to a thread.
import PostalMime from 'postal-mime';
import type { Ctx } from './env';
import { getTenant, listTenants, type Tenant } from './db';
import { converse } from './chat/rag';
import { addMessages, createThread, getThread, type Thread } from './threads';
import { buildReplyMime, isAutomated, stripQuoted } from './mime';
import { htmlToText } from './kb/text';
import { reportError } from './sentry';

/** The subset of ForwardableEmailMessage used here (lets tests inject a fake). */
export interface InboundEmail {
	from: string;
	to: string;
	headers: Headers;
	raw: ReadableStream<Uint8Array> | Uint8Array;
	setReject(reason: string): void;
	reply(raw: string, from: string, to: string): Promise<void>;
}

export interface EmailOutcome {
	status: 'replied' | 'skipped' | 'rejected' | 'handoff' | 'error';
	reason?: string;
	tenant?: string;
	thread_id?: string;
	reply?: string;
}

async function resolveTenant(c: Ctx, to: string): Promise<Tenant | null> {
	const addr = to.toLowerCase();
	const tenants = await listTenants(c.db);
	const mapped = tenants.find((t) => t.settings.email.addresses.includes(addr));
	if (mapped) return mapped;
	if (c.env.DEFAULT_TENANT) return getTenant(c.db, c.env.DEFAULT_TENANT);
	return tenants.length === 1 ? tenants[0] : null;
}

const angle = (id: string | undefined | null) => (id ? (id.trim().startsWith('<') ? id.trim() : `<${id.trim()}>`) : null);

async function findThread(c: Ctx, t: Tenant, ids: string[]): Promise<Thread | null> {
	for (const id of ids) {
		const row = await c.db.prepare("SELECT thread_id FROM messages WHERE tenant_id = ? AND external_id = ? LIMIT 1").bind(t.id, id).first<{ thread_id: string }>();
		if (row) return getThread(c.db, t.id, row.thread_id);
	}
	return null;
}

export async function handleEmail(c: Ctx, msg: InboundEmail): Promise<EmailOutcome> {
	if (isAutomated(msg.from, msg.headers)) return { status: 'skipped', reason: 'automated sender' };
	const t = await resolveTenant(c, msg.to);
	if (!t) {
		msg.setReject('Unknown recipient');
		return { status: 'rejected', reason: 'no tenant for recipient' };
	}
	if (!t.settings.email.enabled) return { status: 'skipped', reason: 'email channel disabled', tenant: t.id };

	const raw = msg.raw instanceof Uint8Array ? msg.raw : new Uint8Array(await new Response(msg.raw).arrayBuffer());
	const parsed = await PostalMime.parse(raw);
	const subject = parsed.subject || msg.headers.get('subject') || '';
	const body = parsed.text || (parsed.html ? htmlToText(parsed.html).text : '');
	const question = stripQuoted(body).slice(0, 8000) || subject;
	const messageId = angle(parsed.messageId || msg.headers.get('message-id'));
	const inReplyTo = angle(parsed.inReplyTo || msg.headers.get('in-reply-to'));
	const references = (parsed.references || msg.headers.get('references') || '').trim();
	const fromAddr = parsed.from?.address || msg.from;

	const refIds = [inReplyTo, ...references.split(/\s+/).filter(Boolean).map(angle)].filter(Boolean) as string[];
	let thread = await findThread(c, t, refIds);
	if (!thread) thread = await createThread(c.db, t.id, { channel: 'email', user_ref: fromAddr, subject });

	const result = await converse(c, { tenant: t, thread, userText: subject && thread.message_count === 0 ? `${subject}\n\n${question}` : question, external_id: messageId ?? undefined });
	if (result.handoff && !result.text) return { status: 'handoff', tenant: t.id, thread_id: thread.id };

	const domain = msg.to.split('@')[1] || 'support-agent.local';
	const ourId = `<${crypto.randomUUID()}@${domain}>`;
	const sig = t.settings.email.signature ? `\n\n-- \n${t.settings.email.signature}` : '';
	const mime = buildReplyMime({ from: msg.to, fromName: t.settings.email.from_name, to: fromAddr, subject, inReplyTo: messageId, references, text: result.text + sig, messageId: ourId });
	try {
		await msg.reply(mime, msg.to, msg.from);
	} catch (e) {
		await reportError(c, e, { where: 'email.reply', tenant: t.id });
		return { status: 'error', reason: (e as Error).message, tenant: t.id, thread_id: thread.id };
	}
	if (result.message_id) await c.db.prepare('UPDATE messages SET external_id = ? WHERE id = ?').bind(ourId, result.message_id).run();
	else await addMessages(c.db, thread, [{ role: 'system', content: `Emailed reply ${ourId}`, external_id: ourId }]);
	return { status: 'replied', tenant: t.id, thread_id: thread.id, reply: mime };
}
