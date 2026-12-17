// Slack: human handoff (incoming webhook or Web API bot with threads), agent replies via the Events API,
// and internal team support (answers @mentions with the knowledge base).
import type { Ctx } from './env';
import type { Tenant } from './db';
import { tenantSecret } from './db';
import type { Thread } from './threads';
import { hex, timingSafeEqual } from './util';

const enc = new TextEncoder();

export function slackApiBase(c: Ctx): string {
	return (c.env.SLACK_API_BASE || 'https://slack.com/api').replace(/\/+$/, '');
}

/** Verifies X-Slack-Signature (v0 HMAC-SHA256 over "v0:{ts}:{body}") with a 5-minute replay window. */
export async function verifySlackSignature(secret: string, timestamp: string | null, body: string, signature: string | null, nowSec = Math.floor(Date.now() / 1000)): Promise<boolean> {
	if (!secret || !timestamp || !signature) return false;
	const ts = Number(timestamp);
	if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) return false;
	const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
	const mac = await crypto.subtle.sign('HMAC', key, enc.encode(`v0:${timestamp}:${body}`));
	return timingSafeEqual(`v0=${hex(mac)}`, signature);
}

async function slackApi(c: Ctx, token: string, method: string, body: Record<string, unknown>): Promise<any> {
	c.budget.take();
	const r = await fetch(`${slackApiBase(c)}/${method}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json; charset=utf-8', authorization: `Bearer ${token}` },
		body: JSON.stringify(body),
	});
	const j: any = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
	if (!j.ok) throw new Error(`Slack ${method}: ${j.error ?? 'error'}`);
	return j;
}

export function slackConfigured(t: Tenant): boolean {
	return t.settings.slack.mode !== 'off';
}

/**
 * Posts a message about a thread to Slack. In bot mode the first post creates the Slack thread (its ts is returned and
 * stored), later posts reply inside it. In webhook mode each post is a standalone message.
 */
export async function postToSlack(c: Ctx, t: Tenant, thread: Thread, text: string, opts: { root?: boolean } = {}): Promise<{ channel?: string; ts?: string } | null> {
	const s = t.settings.slack;
	if (s.mode === 'bot') {
		const token = await tenantSecret(c.env, t, 'slack_bot_token');
		const channel = thread.slack_channel || s.channel;
		if (!token || !channel) throw new Error('Slack bot mode needs slack_bot_token and slack.channel');
		const body: Record<string, unknown> = { channel, text, unfurl_links: false, unfurl_media: false };
		if (thread.slack_ts && !opts.root) body.thread_ts = thread.slack_ts;
		const j = await slackApi(c, token, 'chat.postMessage', body);
		return { channel: j.channel ?? channel, ts: j.ts };
	}
	if (s.mode === 'webhook') {
		const url = await tenantSecret(c.env, t, 'slack_webhook_url');
		if (!url) throw new Error('Slack webhook mode needs slack_webhook_url');
		c.budget.take();
		const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
		if (!r.ok) throw new Error(`Slack webhook: HTTP ${r.status}`);
		return null;
	}
	return null;
}

export function handoffSummary(t: Tenant, thread: Thread, reason: string, transcript: { role: string; content: string }[], adminUrl: string): string {
	const lines = transcript.slice(-8).map((m) => `*${m.role === 'user' ? 'Customer' : m.role === 'agent' ? 'Agent' : 'Bot'}:* ${m.content.slice(0, 400)}`);
	const mood = thread.sentiment === null ? 'n/a' : thread.sentiment <= -0.2 ? `negative (${thread.sentiment})` : thread.sentiment >= 0.2 ? `positive (${thread.sentiment})` : `neutral (${thread.sentiment})`;
	return [
		`:raising_hand: *Handoff requested* — ${t.name} · ${thread.channel}${thread.user_ref ? ` · ${thread.user_ref}` : ''}`,
		`*Reason:* ${reason || 'n/a'} · *Sentiment:* ${mood} · *Thread:* \`${thread.id}\``,
		...lines,
		t.settings.slack.mode === 'bot' ? '_Reply in this Slack thread to answer the customer._' : `_Answer from the admin panel: ${adminUrl}_`,
	].join('\n');
}

export async function slackPostAnswer(c: Ctx, t: Tenant, channel: string, threadTs: string, text: string): Promise<void> {
	const token = await tenantSecret(c.env, t, 'slack_bot_token');
	if (!token) return;
	await slackApi(c, token, 'chat.postMessage', { channel, thread_ts: threadTs, text, unfurl_links: false });
}

/** Strips Slack markup (<@U123>, <http://x|label>) from an incoming message. */
export function cleanSlackText(s: string): string {
	return s
		.replace(/<@[A-Z0-9]+>/g, '')
		.replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
		.replace(/<(https?:[^>]+)>/g, '$1')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&amp;/g, '&')
		.trim();
}
