// Optional Sentry error reporting via the envelope endpoint (no SDK; one subrequest per error, best effort).
import type { Ctx } from './env';

export function parseDsn(dsn: string): { url: string; key: string } | null {
	try {
		const u = new URL(dsn);
		const project = u.pathname.replace(/^\//, '');
		if (!u.username || !project) return null;
		return { url: `${u.protocol}//${u.host}/api/${project}/envelope/`, key: u.username };
	} catch {
		return null;
	}
}

export async function reportError(c: Ctx, err: unknown, extra: Record<string, unknown> = {}): Promise<void> {
	console.error('[support-agent]', extra, err);
	const dsn = c.env.SENTRY_DSN;
	if (!dsn) return;
	const p = parseDsn(dsn);
	if (!p) return;
	try {
		if (c.budget.left() < 1) return;
		c.budget.take();
		const e = err instanceof Error ? err : new Error(String(err));
		const event = {
			event_id: crypto.randomUUID().replace(/-/g, ''),
			timestamp: Date.now() / 1000,
			platform: 'javascript',
			level: 'error',
			server_name: 'support-agent-worker',
			exception: { values: [{ type: e.name, value: e.message, stacktrace: e.stack ? { frames: [] } : undefined }] },
			extra: { ...extra, stack: e.stack },
		};
		const body = `${JSON.stringify({ event_id: event.event_id, dsn })}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify(event)}\n`;
		await fetch(p.url, { method: 'POST', headers: { 'content-type': 'application/x-sentry-envelope', 'x-sentry-auth': `Sentry sentry_version=7, sentry_key=${p.key}, sentry_client=support-agent/1.0` }, body });
	} catch {
		/* never let reporting break a request */
	}
}
