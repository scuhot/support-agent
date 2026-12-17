import { useState } from 'react';
import { api } from '../api';
import { Badge, Card, Field, fmtTime, Modal, useApp, useLoad } from '../ui';

interface Doc {
	id: string;
	title: string;
	source: string;
	content_type: string;
	current_version: number;
	status: string;
	chunk_count: number;
	error: string | null;
	updated_at: number;
}
const STATUS_KIND: Record<string, string> = { ready: 'ok', indexing: 'warn', pending: 'warn', error: 'err' };

export function Knowledge() {
	const { t, tenant, toast, lang } = useApp();
	const base = `/tenants/${tenant!.id}`;
	const [docs, reload] = useLoad<{ data: Doc[]; total: number }>(() => api(`${base}/documents`), [tenant?.id]);
	const [file, setFile] = useState<File | null>(null);
	const [title, setTitle] = useState('');
	const [source, setSource] = useState('');
	const [text, setText] = useState('');
	const [busy, setBusy] = useState(false);
	const [targetId, setTargetId] = useState<string>('');
	const [versions, setVersions] = useState<{ doc: Doc; list: any[] } | null>(null);
	const [view, setView] = useState<any>(null);
	const [q, setQ] = useState('');
	const [threshold, setThreshold] = useState<number>(tenant!.settings.knowledge_base.similarity_threshold);
	const [results, setResults] = useState<any>(null);

	const upload = async () => {
		if (!file && !text.trim()) return;
		setBusy(true);
		try {
			let r: any;
			if (file) {
				const fd = new FormData();
				fd.append('file', file);
				if (title) fd.append('title', title);
				if (source) fd.append('source', source);
				if (targetId) fd.append('id', targetId);
				r = await api(`${base}/documents`, { method: 'POST', body: fd });
			} else r = await api(`${base}/documents`, { method: 'POST', json: { title, source, content: text, content_type: /<\w+[^>]*>/.test(text) ? 'text/html' : 'text/markdown', id: targetId || undefined } });
			toast(r.unchanged ? 'unchanged' : `v${r.version} · ${r.indexed} indexed${r.pending ? `, ${r.pending} pending` : ''}`);
			setFile(null);
			setText('');
			setTitle('');
			setSource('');
			setTargetId('');
			(document.getElementById('kb-file') as HTMLInputElement | null)?.value && ((document.getElementById('kb-file') as HTMLInputElement).value = '');
			reload();
		} catch (e) {
			toast((e as Error).message, 'err');
		} finally {
			setBusy(false);
		}
	};
	const act = async (fn: () => Promise<any>, msg?: (r: any) => string) => {
		try {
			const r = await fn();
			if (msg) toast(msg(r));
			reload();
		} catch (e) {
			toast((e as Error).message, 'err');
		}
	};
	const openVersions = async (doc: Doc) => setVersions({ doc, list: (await api<{ data: any[] }>(`${base}/documents/${doc.id}/versions`)).data });
	const search = async () => {
		if (!q.trim()) return;
		try {
			setResults(await api(`${base}/search`, { method: 'POST', json: { query: q, threshold } }));
		} catch (e) {
			toast((e as Error).message, 'err');
		}
	};

	return (
		<div className="stack">
			<div className="grid2">
				<Card title={t.upload}>
					<p className="muted sm">{t.uploadHint}</p>
					<Field label={t.file}>
						<input id="kb-file" type="file" accept=".txt,.md,.markdown,.html,.htm,.pdf,text/plain,text/markdown,text/html,application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
					</Field>
					<div className="grid2">
						<Field label={t.title}>
							<input value={title} onChange={(e) => setTitle(e.target.value)} />
						</Field>
						<Field label={t.sourceUrl}>
							<input value={source} onChange={(e) => setSource(e.target.value)} placeholder="https://help.example.com/…" />
						</Field>
					</div>
					<Field label={t.pasteText}>
						<textarea rows={5} value={text} onChange={(e) => setText(e.target.value)} disabled={!!file} />
					</Field>
					<div className="row between">
						<span className="xs muted">{targetId ? `${t.uploadNewVersion}: ${targetId}` : ''}</span>
						<button className="btn primary" disabled={busy || (!file && !text.trim())} onClick={upload}>
							{busy ? t.loading : t.upload}
						</button>
					</div>
				</Card>
				<Card title={t.searchTester}>
					<div className="row gap">
						<input className="grow" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && search()} placeholder={t.query} />
						<button className="btn primary" onClick={search}>
							{t.search}
						</button>
					</div>
					<label className="row gap sm" style={{ marginTop: 8 }}>
						<span className="muted">{t.threshold}</span>
						<input type="range" min={0} max={1} step={0.01} value={threshold} onChange={(e) => setThreshold(Number(e.target.value))} />
						<b>{threshold.toFixed(2)}</b>
					</label>
					{results && (
						<div className="results">
							<div className="xs muted">
								{results.backend} · {results.ms} ms
							</div>
							{results.data.length ? (
								results.data.map((h: any) => (
									<div className="hit" key={h.chunk_id}>
										<div className="row between">
											<b>{h.title}</b>
											<Badge kind={h.score >= threshold + 0.1 ? 'ok' : 'warn'}>
												{t.score} {h.score.toFixed(3)}
											</Badge>
										</div>
										<p className="sm">{h.content.slice(0, 280)}…</p>
									</div>
								))
							) : (
								<p className="muted">{t.noResults}</p>
							)}
						</div>
					)}
				</Card>
			</div>
			<Card
				title={`${t.documents} (${docs?.total ?? 0}/${tenant!.settings.knowledge_base.max_documents})`}
				actions={
					<>
						<button className="btn sm" onClick={() => act(() => api(`${base}/kb/process?retry=1`, { method: 'POST' }), (r) => `${r.indexed} indexed, ${r.pending} pending`)}>
							{t.processPending}
						</button>
						<button className="btn sm" onClick={() => confirm(`${t.reindexAll}?`) && act(() => api(`${base}/reindex`, { method: 'POST' }), (r) => `${r.queued} queued, ${r.indexed} indexed`)}>
							{t.reindexAll}
						</button>
						<button className="btn sm" onClick={reload}>
							{t.refresh}
						</button>
					</>
				}
			>
				<table className="tbl">
					<thead>
						<tr>
							<th>{t.title}</th>
							<th>{t.status}</th>
							<th>{t.version}</th>
							<th>{t.chunkCount}</th>
							<th>{t.updated}</th>
							<th>{t.actions}</th>
						</tr>
					</thead>
					<tbody>
						{(docs?.data ?? []).map((d) => (
							<tr key={d.id}>
								<td>
									<b>{d.title}</b>
									<div className="xs muted">
										{d.content_type} · <span className="mono">{d.id}</span>
									</div>
									{d.error && <div className="xs err-text">{d.error}</div>}
								</td>
								<td>
									<Badge kind={STATUS_KIND[d.status]}>{d.status}</Badge>
								</td>
								<td>v{d.current_version}</td>
								<td>{d.chunk_count}</td>
								<td className="sm">{fmtTime(d.updated_at, lang)}</td>
								<td className="nowrap">
									<button className="btn sm" onClick={async () => setView(await api(`${base}/documents/${d.id}`))}>
										{t.view}
									</button>{' '}
									<button className="btn sm" onClick={() => openVersions(d)}>
										{t.versions}
									</button>{' '}
									<button className="btn sm" onClick={() => setTargetId(d.id)} title={t.uploadNewVersion}>
										↑
									</button>{' '}
									<button className="btn sm" onClick={() => act(() => api(`${base}/documents/${d.id}/reindex`, { method: 'POST' }), (r) => `${r.indexed} indexed`)}>
										{t.reindex}
									</button>{' '}
									<button className="btn sm danger" onClick={() => confirm(t.confirmDelete) && act(() => api(`${base}/documents/${d.id}`, { method: 'DELETE' }))}>
										{t.delete}
									</button>
								</td>
							</tr>
						))}
					</tbody>
				</table>
			</Card>
			{versions && (
				<Modal title={`${t.versions} · ${versions.doc.title}`} onClose={() => setVersions(null)}>
					<table className="tbl">
						<thead>
							<tr>
								<th>{t.version}</th>
								<th>{t.title}</th>
								<th>{t.size}</th>
								<th>{t.note}</th>
								<th>{t.created}</th>
								<th />
							</tr>
						</thead>
						<tbody>
							{versions.list.map((v) => (
								<tr key={v.version}>
									<td>
										v{v.version} {v.version === versions.doc.current_version && <Badge kind="ok">current</Badge>}
									</td>
									<td>{v.title}</td>
									<td>{v.size}</td>
									<td className="sm">{v.note}</td>
									<td className="sm">{fmtTime(v.created_at, lang)}</td>
									<td>
										{v.version !== versions.doc.current_version && (
											<button
												className="btn sm"
												onClick={async () => {
													await act(() => api(`${base}/documents/${versions.doc.id}/rollback`, { method: 'POST', json: { version: v.version } }), (r) => `v${r.version}`);
													setVersions(null);
												}}
											>
												{t.rollback}
											</button>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</Modal>
			)}
			{view && (
				<Modal title={view.title} onClose={() => setView(null)} wide>
					<div className="xs muted">
						v{view.current_version} · {view.chunks.length} {t.chunkCount.toLowerCase()} · {view.chunks.filter((c: any) => c.state === 'indexed').length} indexed
					</div>
					<pre className="doc-text">{view.text}</pre>
				</Modal>
			)}
		</div>
	);
}
