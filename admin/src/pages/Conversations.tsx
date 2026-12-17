import { useEffect, useState } from 'react';
import { api, download } from '../api';
import { Badge, Card, fmtTime, sentimentKind, useApp, useLoad } from '../ui';

interface Thread {
	id: string;
	channel: string;
	user_ref: string;
	subject: string;
	status: 'open' | 'handoff' | 'closed';
	sentiment: number | null;
	message_count: number;
	updated_at: number;
	handoff_reason: string | null;
	slack_ts: string | null;
}
interface Msg {
	id: number;
	role: 'user' | 'assistant' | 'agent' | 'system';
	content: string;
	citations: { index: number; title: string; score: number }[];
	sentiment: number | null;
	model: string | null;
	cached: boolean;
	created_at: number;
}
const STATUS_KIND = { open: 'ok', handoff: 'warn', closed: 'muted' } as const;

export function Conversations({ selected }: { selected: string }) {
	const { t, tenant, toast, lang } = useApp();
	const base = `/tenants/${tenant!.id}`;
	const [status, setStatus] = useState('');
	const [channel, setChannel] = useState('');
	const [q, setQ] = useState('');
	const [list, reload] = useLoad<{ data: Thread[]; total: number }>(() => api(`${base}/threads?status=${status}&channel=${channel}&q=${encodeURIComponent(q)}&limit=100`), [tenant?.id, status, channel, q]);
	const [thread, setThread] = useState<(Thread & { messages: Msg[] }) | null>(null);
	const [reply, setReply] = useState('');

	const open = async (id: string) => {
		try {
			setThread(await api(`${base}/threads/${id}`));
			if (location.hash !== `#/conversations/${id}`) history.replaceState(null, '', `#/conversations/${id}`);
		} catch (e) {
			toast((e as Error).message, 'err');
		}
	};
	useEffect(() => {
		if (selected) open(selected);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [selected, tenant?.id]);
	useEffect(() => {
		if (!thread || thread.status !== 'handoff') return;
		const i = setInterval(() => open(thread.id), 5000);
		return () => clearInterval(i);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [thread?.id, thread?.status]);

	const act = async (path: string, json: unknown = {}) => {
		try {
			await api(`${base}/threads/${thread!.id}/${path}`, { method: 'POST', json });
			await open(thread!.id);
			reload();
		} catch (e) {
			toast((e as Error).message, 'err');
		}
	};
	const send = async () => {
		if (!reply.trim()) return;
		await act('reply', { content: reply });
		setReply('');
	};

	return (
		<div className="conv">
			<Card
				className="conv-list"
				title={`${t.conversations} (${list?.total ?? 0})`}
				actions={
					<>
						<button className="btn sm" onClick={() => download(`${base}/export?format=json`, 'conversations.json')}>
							JSON
						</button>
						<button className="btn sm" onClick={() => download(`${base}/export?format=csv`, 'conversations.csv')}>
							CSV
						</button>
					</>
				}
			>
				<div className="row gap wrap filters">
					<select value={status} onChange={(e) => setStatus(e.target.value)} aria-label={t.status}>
						<option value="">
							{t.status}: {t.all}
						</option>
						<option value="open">{t.open}</option>
						<option value="handoff">{t.handoff}</option>
						<option value="closed">{t.closed}</option>
					</select>
					<select value={channel} onChange={(e) => setChannel(e.target.value)} aria-label={t.channel}>
						<option value="">
							{t.channel}: {t.all}
						</option>
						{['web', 'email', 'slack', 'api'].map((c) => (
							<option key={c} value={c}>
								{c}
							</option>
						))}
					</select>
					<input className="grow" placeholder={t.search} value={q} onChange={(e) => setQ(e.target.value)} />
				</div>
				<ul className="threads">
					{(list?.data ?? []).map((th) => (
						<li key={th.id} className={thread?.id === th.id ? 'on' : ''} onClick={() => open(th.id)}>
							<div className="row between">
								<b className="ellipsis">{th.subject || th.user_ref || th.id}</b>
								<Badge kind={STATUS_KIND[th.status]}>{t[th.status]}</Badge>
							</div>
							<div className="row between xs muted">
								<span className="ellipsis">
									{th.channel} · {th.message_count} · {th.user_ref}
								</span>
								<span className="nowrap">{fmtTime(th.updated_at, lang)}</span>
							</div>
							{th.sentiment !== null && <span className={`sdot ${sentimentKind(th.sentiment)}`} title={`${t.sentiment} ${th.sentiment}`} />}
						</li>
					))}
				</ul>
			</Card>
			<Card
				className="conv-view"
				title={thread ? thread.subject || thread.id : t.conversations}
				actions={
					thread && (
						<>
							<button className="btn sm" onClick={() => download(`${base}/export?format=json&thread=${thread.id}`, `${thread.id}.json`)}>
								{t.exportJson}
							</button>
							<button className="btn sm" onClick={() => download(`${base}/export?format=csv&thread=${thread.id}`, `${thread.id}.csv`)}>
								{t.exportCsv}
							</button>
							{thread.status !== 'handoff' ? (
								<button className="btn sm warnb" onClick={() => act('handoff', { reason: 'admin' })}>
									{t.handOff}
								</button>
							) : (
								<button className="btn sm okb" onClick={() => act('status', { status: 'open' })}>
									{t.resumeBot}
								</button>
							)}
							{thread.status !== 'closed' && (
								<button className="btn sm" onClick={() => act('status', { status: 'closed' })}>
									{t.closeThread}
								</button>
							)}
						</>
					)
				}
			>
				{!thread ? (
					<p className="muted">{t.selectThread}</p>
				) : (
					<>
						<div className="row gap wrap xs muted">
							<Badge kind={STATUS_KIND[thread.status]}>{t[thread.status]}</Badge>
							<span>{thread.channel}</span>
							<span>{thread.user_ref}</span>
							{thread.sentiment !== null && <Badge kind={sentimentKind(thread.sentiment)}>{`${t.sentiment} ${thread.sentiment}`}</Badge>}
							<span className="mono">{thread.id}</span>
						</div>
						{thread.status === 'handoff' && <div className="notice">{t.botSilent}</div>}
						<div className="msgs">
							{thread.messages.map((m) => (
								<div key={m.id} className={`msg ${m.role}`}>
									<div className="xs muted row gap">
										<b>{t[`role_${m.role}` as const]}</b>
										<span>{fmtTime(m.created_at, lang)}</span>
										{m.model && <span>{m.model}</span>}
										{m.cached && <Badge>{t.cached}</Badge>}
										{m.sentiment !== null && <Badge kind={sentimentKind(m.sentiment)}>{m.sentiment}</Badge>}
									</div>
									<div className="msg-body">{m.content}</div>
									{m.citations?.length > 0 && (
										<div className="xs muted">
											{m.citations.map((c) => (
												<span key={c.index} className="cite">
													[{c.index}] {c.title} ({c.score})
												</span>
											))}
										</div>
									)}
								</div>
							))}
						</div>
						<div className="reply">
							<textarea rows={3} placeholder={t.replyAsAgent} value={reply} onChange={(e) => setReply(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && (e.metaKey || e.ctrlKey) && send()} />
							<button className="btn primary" onClick={send} disabled={!reply.trim()}>
								{t.send}
							</button>
						</div>
					</>
				)}
			</Card>
		</div>
	);
}
