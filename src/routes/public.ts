// Unauthenticated endpoints: widget config and the Slack Events API receiver (signature-verified).
import type { Ctx } from '../env';
import { getTenant, mustTenant, tenantSecret } from '../db';
import { HttpError, json, notFound, unauthorized } from '../http';
import { cleanSlackText, slackPostAnswer, verifySlackSignature } from '../slack';
import { addAgentReply } from '../handoff';
import { converse } from '../chat/rag';
import { createThread, getThread, type Thread } from '../threads';
import { reportError } from '../sentry';

/** GET /config/{tenant}: public widget settings (no secrets). */
export async function widgetConfig(c: Ctx, tenantId: string): Promise<Response> {
	const t = await getTenant(c.db, tenantId);
	if (!t) throw notFound('Unknown tenant');
	const w = t.settings.widget;
	return json(
		{
			tenant: t.id,
			name: t.name,
			widget: {
				position: w.position,
				primary_color: w.primary_color,
				logo_url: w.logo_url,
				welcome_message: w.welcome_message,
				title: w.title,
				theme: w.theme,
				require_consent: w.require_consent,
				handoff_enabled: w.handoff_enabled,
				language: w.language,
			},
			api_base: c.origin,
		},
		200,
		{ 'cache-control': 'public, max-age=60' },
	);
}

/** POST /slack/events/{tenant} */
export async function slackEvents(c: Ctx, req: Request, tenantId: string): Promise<Response> {
	const t = await mustTenant(c.db, tenantId);
	const raw = await req.text();
	const secret = await tenantSecret(c.env, t, 'slack_signing_secret');
	if (!secret) throw new HttpError(503, 'slack_not_configured', 'slack_signing_secret is not set for this tenant');
	if (!(await verifySlackSignature(secret, req.headers.get('x-slack-request-timestamp'), raw, req.headers.get('x-slack-signature')))) throw unauthorized('Bad Slack signature');
	const body = JSON.parse(raw);
	if (body.type === 'url_verification') return json({ challenge: body.challenge });
	if (req.headers.get('x-slack-retry-num')) return json({ ok: true, retry: true }); // first delivery was already handled
	if (body.type !== 'event_callback' || !body.event) return json({ ok: true });
	const ev = body.event as { type: string; user?: string; bot_id?: string; subtype?: string; text?: string; ts: string; thread_ts?: string; channel: string };
	if (ev.bot_id || (ev.subtype && ev.subtype !== 'thread_broadcast')) return json({ ok: true, ignored: 'bot or subtype' });
	const text = cleanSlackText(ev.text ?? '');
	if (!text) return json({ ok: true, ignored: 'empty' });

	// A reply inside a handoff thread -> deliver to the customer as an agent message.
	if (ev.thread_ts) {
		const th = await c.db.prepare("SELECT * FROM threads WHERE tenant_id = ? AND slack_ts = ? AND channel != 'slack' LIMIT 1").bind(t.id, ev.thread_ts).first<Thread>();
		if (th) {
			if (ev.type === 'message' || ev.type === 'app_mention') {
				const dup = await c.db.prepare('SELECT 1 FROM messages WHERE thread_id = ? AND external_id = ?').bind(th.id, ev.ts).first();
				if (!dup) await addAgentReply(c, t, th, text, { external_id: ev.ts, agent: ev.user ? `slack:${ev.user}` : 'slack' });
			}
			return json({ ok: true, delivered: th.id });
		}
	}

	// Internal team support: @mention -> knowledge-base answer in the Slack thread.
	if (ev.type === 'app_mention' && t.settings.slack.answer_mentions && t.settings.slack.mode === 'bot') {
		const root = ev.thread_ts || ev.ts;
		c.ec.waitUntil(
			(async () => {
				try {
					let th = await c.db.prepare("SELECT * FROM threads WHERE tenant_id = ? AND slack_ts = ? AND channel = 'slack' LIMIT 1").bind(t.id, root).first<Thread>();
					if (!th) {
						th = await createThread(c.db, t.id, { channel: 'slack', user_ref: ev.user ?? '', subject: text.slice(0, 120) });
						await c.db.prepare('UPDATE threads SET slack_channel = ?, slack_ts = ? WHERE id = ?').bind(ev.channel, root, th.id).run();
						th = (await getThread(c.db, t.id, th.id))!;
					}
					const r = await converse(c, { tenant: t, thread: th, userText: text, external_id: ev.ts });
					if (r.text) await slackPostAnswer(c, t, ev.channel, root, r.text);
				} catch (e) {
					await reportError(c, e, { where: 'slack.mention', tenant: t.id });
				}
			})(),
		);
		return json({ ok: true, answering: true });
	}
	return json({ ok: true });
}
