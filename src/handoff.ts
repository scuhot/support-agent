// Human handoff: marks the thread (the bot stops replying), notifies Slack, and relays later messages both ways.
import type { Ctx } from './env';
import type { Tenant } from './db';
import { addMessages, recentMessages, setHandoff, type Thread } from './threads';
import { handoffSummary, postToSlack, slackConfigured } from './slack';
import { reportError } from './sentry';

export async function requestHandoff(c: Ctx, t: Tenant, thread: Thread, reason: string): Promise<{ status: 'handoff'; slack: 'posted' | 'not_configured' | 'failed'; slack_error?: string; already?: boolean }> {
	if (thread.status === 'handoff') return { status: 'handoff', slack: thread.slack_ts ? 'posted' : 'not_configured', already: true };
	let slack: 'posted' | 'not_configured' | 'failed' = 'not_configured';
	let slackInfo: { channel?: string; ts?: string } | null = null;
	let slack_error: string | undefined;
	if (slackConfigured(t)) {
		try {
			const transcript = await recentMessages(c.db, thread.id, 8);
			slackInfo = await postToSlack(c, t, thread, handoffSummary(t, thread, reason, transcript, `${c.origin}/admin/#/conversations/${thread.id}`), { root: true });
			slack = 'posted';
		} catch (e) {
			slack = 'failed';
			slack_error = (e as Error).message;
			c.ec.waitUntil(reportError(c, e, { where: 'handoff.slack', tenant: t.id }));
		}
	}
	await setHandoff(c.db, thread, reason || 'requested', { channel: slackInfo?.channel ?? null, ts: slackInfo?.ts ?? null });
	if (slackInfo?.ts) thread.slack_ts = slackInfo.ts;
	if (slackInfo?.channel) thread.slack_channel = slackInfo.channel;
	await addMessages(c.db, thread, [{ role: 'system', content: `Handoff requested${reason ? `: ${reason}` : ''}` }]);
	return { status: 'handoff', slack, ...(slack_error ? { slack_error } : {}) };
}

/** Relays a customer message on a handed-off thread to Slack (best effort). */
export async function relayCustomerMessage(c: Ctx, t: Tenant, thread: Thread, text: string): Promise<void> {
	if (!slackConfigured(t)) return;
	try {
		const prefix = t.settings.slack.mode === 'bot' ? '*Customer:* ' : `*Customer* (\`${thread.id}\`): `;
		await postToSlack(c, t, thread, prefix + text.slice(0, 3000));
	} catch (e) {
		c.ec.waitUntil(reportError(c, e, { where: 'handoff.relay', tenant: t.id }));
	}
}

/** Stores an agent reply (from Slack or the admin panel) on the thread; the widget picks it up by polling. */
export async function addAgentReply(c: Ctx, t: Tenant, thread: Thread, text: string, opts: { mirrorToSlack?: boolean; external_id?: string; agent?: string } = {}): Promise<number> {
	const [id] = await addMessages(c.db, thread, [{ role: 'agent', content: text, external_id: opts.external_id ?? null, model: opts.agent ?? null }]);
	if (opts.mirrorToSlack && t.settings.slack.mode === 'bot' && thread.slack_ts) {
		try {
			await postToSlack(c, t, thread, `*Agent (admin panel):* ${text.slice(0, 3000)}`);
		} catch (e) {
			c.ec.waitUntil(reportError(c, e, { where: 'agent.mirror', tenant: t.id }));
		}
	}
	return id;
}
