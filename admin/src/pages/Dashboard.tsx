import { api } from '../api';
import { fmt } from '../i18n';
import { Badge, Card, sentimentKind, useApp, useLoad } from '../ui';

interface Stats {
	days: number;
	totals: { threads: number; handoffs_open: number; handoffs_total: number; messages: number; answers: number; cache_hits: number; avg_sentiment: number | null };
	per_day: { day: string; user_messages: number; answers: number; agent_messages: number; sentiment: number | null }[];
	by_channel: { channel: string; threads: number }[];
	sentiment: { positive: number | null; neutral: number | null; negative: number | null };
	knowledge_base: { documents: number; chunks: number; pending_chunks: number };
	by_model: { model: string | null; answers: number }[];
}

export function Dashboard() {
	const { t, tenant } = useApp();
	const [s, reload] = useLoad<Stats>(() => api(`/tenants/${tenant!.id}/stats?days=14`), [tenant?.id]);
	if (!s) return <div className="muted">{t.loading}</div>;
	const tot = s.totals;
	const sen = { p: s.sentiment.positive ?? 0, n: s.sentiment.neutral ?? 0, g: s.sentiment.negative ?? 0 };
	const senTotal = sen.p + sen.n + sen.g || 1;
	const max = Math.max(1, ...s.per_day.map((d) => d.user_messages + d.answers + d.agent_messages));
	const avg = tot.avg_sentiment === null ? null : Math.round(tot.avg_sentiment * 100) / 100;
	const stats: [string, string | number, string?][] = [
		[t.threads, tot.threads],
		[t.messages, tot.messages],
		[t.answers, tot.answers, fmt(t.lastDays, { n: s.days })],
		[t.cacheHits, tot.cache_hits, tot.answers ? `${Math.round((tot.cache_hits / tot.answers) * 100)}%` : ''],
		[t.handoffsOpen, tot.handoffs_open, `${tot.handoffs_total} total`],
		[t.documents, s.knowledge_base.documents],
		[t.chunks, s.knowledge_base.chunks, s.knowledge_base.pending_chunks ? `${s.knowledge_base.pending_chunks} ${t.pendingChunks.toLowerCase()}` : ''],
	];
	return (
		<div className="stack">
			<div className="stats">
				{stats.map(([k, v, sub]) => (
					<div className="stat card" key={k}>
						<span className="muted sm">{k}</span>
						<b>{v}</b>
						{sub && <span className="muted xs">{sub}</span>}
					</div>
				))}
				<div className="stat card">
					<span className="muted sm">{t.avgSentiment}</span>
					<b>
						<Badge kind={sentimentKind(avg)}>{avg ?? '—'}</Badge>
					</b>
				</div>
			</div>
			<div className="grid2">
				<Card
					title={`${t.activity} · ${fmt(t.lastDays, { n: s.days })}`}
					actions={
						<button className="btn sm" onClick={reload}>
							{t.refresh}
						</button>
					}
				>
					{s.per_day.length ? (
						<div className="bars" role="img" aria-label={t.activity}>
							{s.per_day.map((d) => (
								<div className="bar-col" key={d.day} title={`${d.day}: ${d.user_messages} / ${d.answers} / ${d.agent_messages}`}>
									<div className="bar-stack" style={{ height: `${((d.user_messages + d.answers + d.agent_messages) / max) * 100}%` }}>
										<span className="seg u" style={{ flex: d.user_messages }} />
										<span className="seg a" style={{ flex: d.answers }} />
										<span className="seg g" style={{ flex: d.agent_messages }} />
									</div>
									<span className="xs muted">{d.day.slice(5)}</span>
								</div>
							))}
						</div>
					) : (
						<p className="muted">—</p>
					)}
					<div className="legend xs">
						<span>
							<i className="dot u" />
							{t.userMessages}
						</span>
						<span>
							<i className="dot a" />
							{t.answers}
						</span>
						<span>
							<i className="dot g" />
							{t.role_agent}
						</span>
					</div>
				</Card>
				<Card title={t.sentiment}>
					<div className="senbar">
						<span className="ok" style={{ flex: sen.p }} />
						<span className="warn" style={{ flex: sen.n }} />
						<span className="err" style={{ flex: sen.g }} />
					</div>
					<div className="row gap wrap sm" style={{ marginTop: 10 }}>
						<Badge kind="ok">
							{t.positive} {Math.round((sen.p / senTotal) * 100)}%
						</Badge>
						<Badge kind="warn">
							{t.neutral} {Math.round((sen.n / senTotal) * 100)}%
						</Badge>
						<Badge kind="err">
							{t.negative} {Math.round((sen.g / senTotal) * 100)}%
						</Badge>
					</div>
					<h4>{t.byChannel}</h4>
					<table className="tbl">
						<tbody>
							{s.by_channel.map((c) => (
								<tr key={c.channel}>
									<td>{c.channel}</td>
									<td className="num">{c.threads}</td>
								</tr>
							))}
						</tbody>
					</table>
					<h4>{t.byModel}</h4>
					<table className="tbl">
						<tbody>
							{s.by_model.map((m) => (
								<tr key={m.model ?? '?'}>
									<td>{m.model ?? '—'}</td>
									<td className="num">{m.answers}</td>
								</tr>
							))}
						</tbody>
					</table>
				</Card>
			</div>
		</div>
	);
}
