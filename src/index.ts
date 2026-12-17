// Support Agent — one Cloudflare Worker: public API + widget config + Slack events (fetch), Email Routing (email),
// incremental KB indexing and housekeeping (scheduled). Static assets (admin panel, widget) are served by Workers assets.
import { EmailMessage } from 'cloudflare:email';
import { mkCtx, type Ctx, type Env } from './env';
import { errorResponse, json, notFound, withCors } from './http';
import { handleApi } from './routes/api';
import { handleAdmin } from './routes/admin';
import { slackEvents, widgetConfig } from './routes/public';
import { handleEmail, type InboundEmail } from './email';
import { processPending } from './kb/documents';
import { pruneRateLimits } from './ratelimit';
import { reportError } from './sentry';

async function handleTest(c: Ctx, req: Request, url: URL): Promise<Response> {
	if (url.pathname === '/__test/email' && req.method === 'POST') {
		const raw = new Uint8Array(await req.arrayBuffer());
		const headers = new Headers();
		const head = new TextDecoder().decode(raw.slice(0, 16384)).split(/\r?\n\r?\n/)[0];
		for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
			const i = line.indexOf(':');
			if (i > 0) headers.append(line.slice(0, i).trim(), line.slice(i + 1).trim());
		}
		let rejected: string | null = null;
		const replies: { from: string; to: string; raw: string }[] = [];
		const msg: InboundEmail = {
			from: url.searchParams.get('from') || 'customer@example.org',
			to: url.searchParams.get('to') || 'support@example.com',
			headers,
			raw,
			setReject: (r) => void (rejected = r),
			reply: async (rawMime, from, to) => void replies.push({ from, to, raw: rawMime }),
		};
		const r = await handleEmail(c, msg);
		return json({ ...r, rejected, replies });
	}
	if (url.pathname === '/__test/cron' && req.method === 'POST') return json(await runScheduled(c));
	return errorResponse(notFound());
}

async function runScheduled(c: Ctx) {
	const kb = await processPending(c, { reserve: 2 });
	await pruneRateLimits(c.db);
	return { kb };
}

const API_CORS = (path: string) => path.startsWith('/v1/') || path.startsWith('/config/');

export default {
	async fetch(req: Request, env: Env, ec: ExecutionContext): Promise<Response> {
		const url = new URL(req.url);
		const path = url.pathname;
		const c = mkCtx(env, ec, url.origin);
		const origin = req.headers.get('origin') || '*';
		try {
			if (req.method === 'OPTIONS' && API_CORS(path)) return withCors(new Response(null, { status: 204 }), origin);
			if (path.startsWith('/v1/')) return withCors(await handleApi(c, req, url), origin);
			const cfg = path.match(/^\/config\/([^/]+)\/?$/);
			if (cfg && req.method === 'GET') return withCors(await widgetConfig(c, decodeURIComponent(cfg[1])), '*');
			const se = path.match(/^\/slack\/events\/([^/]+)\/?$/);
			if (se && req.method === 'POST') return await slackEvents(c, req, decodeURIComponent(se[1]));
			if (path.startsWith('/admin/api/')) return await handleAdmin(c, req, url);
			if (path === '/health') return json({ ok: true, vectorize: !!env.VECTORIZE });
			if (path.startsWith('/__test/')) {
				if (env.ENABLE_TEST_ROUTES !== 'true') throw notFound();
				return await handleTest(c, req, url);
			}
		} catch (e) {
			if (!(e instanceof Error && 'status' in e)) ec.waitUntil(reportError(c, e, { path }));
			const r = errorResponse(e);
			return API_CORS(path) ? withCors(r, origin) : r;
		}
		if (env.ASSETS) return env.ASSETS.fetch(req);
		return errorResponse(notFound());
	},

	async email(message: ForwardableEmailMessage, env: Env, ec: ExecutionContext): Promise<void> {
		const c = mkCtx(env, ec);
		const inbound: InboundEmail = {
			from: message.from,
			to: message.to,
			headers: message.headers,
			raw: message.raw,
			setReject: (r) => message.setReject(r),
			reply: async (raw, from, to) => {
				await message.reply(new EmailMessage(from, to, raw));
			},
		};
		try {
			const r = await handleEmail(c, inbound);
			console.log('email', JSON.stringify({ status: r.status, reason: r.reason, tenant: r.tenant, thread: r.thread_id }));
		} catch (e) {
			await reportError(c, e, { where: 'email' });
			throw e; // let Email Routing retry/bounce
		}
	},

	async scheduled(_event: ScheduledController, env: Env, ec: ExecutionContext): Promise<void> {
		const c = mkCtx(env, ec);
		try {
			await runScheduled(c);
		} catch (e) {
			await reportError(c, e, { where: 'scheduled' });
		}
	},
} satisfies ExportedHandler<Env>;
