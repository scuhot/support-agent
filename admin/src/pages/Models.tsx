import { useState } from 'react';
import { api, type Model } from '../api';
import { Badge, Card, Field, Modal, useApp, useLoad } from '../ui';

const CHAT_SCHEMA_EXAMPLE = JSON.stringify(
	{
		request_template: { model: '{{model}}', input: '{{messages}}', stream: true, options: { temperature: '{{temperature}}' } },
		headers: { authorization: 'Bearer {{api_key}}' },
		stream_format: 'auto',
		stream_path: 'delta.text',
		response_path: 'output.text',
		error_path: 'error.message',
	},
	null,
	2,
);
const EMBED_SCHEMA_EXAMPLE = JSON.stringify({ request_template: { model: '{{model}}', texts: '{{input}}' }, headers: { 'x-api-key': '{{api_key}}' }, response_path: 'vectors[*].values' }, null, 2);

type Draft = Partial<Model> & { schemaText?: string; paramsText?: string; api_key_input?: string };

export function Models() {
	const { t, tenant, toast } = useApp();
	const [models, reload] = useLoad<Model[]>(async () => (await api<{ data: Model[] }>(`/tenants/${tenant!.id}/models`)).data, [tenant?.id]);
	const [edit, setEdit] = useState<Draft | null>(null);
	const [tests, setTests] = useState<Record<string, any>>({});

	const move = async (type: string, list: Model[], i: number, dir: -1 | 1) => {
		const ids = list.map((m) => m.id);
		const j = i + dir;
		if (j < 0 || j >= ids.length) return;
		[ids[i], ids[j]] = [ids[j], ids[i]];
		await api(`/tenants/${tenant!.id}/models/reorder`, { method: 'POST', json: { type, ids } });
		reload();
	};
	const test = async (m: Model) => {
		setTests((x) => ({ ...x, [m.id]: { running: true } }));
		const r = await api(`/tenants/${tenant!.id}/models/${m.id}/test`, { method: 'POST' }).catch((e) => ({ ok: false, error: e.message }));
		setTests((x) => ({ ...x, [m.id]: r }));
	};
	const toggle = async (m: Model) => {
		await api(`/tenants/${tenant!.id}/models/${m.id}`, { method: 'PATCH', json: { enabled: !m.enabled } });
		reload();
	};
	const del = async (m: Model) => {
		if (!confirm(t.confirmDelete)) return;
		await api(`/tenants/${tenant!.id}/models/${m.id}`, { method: 'DELETE' });
		reload();
	};

	const section = (type: 'chat' | 'embedding') => {
		const list = (models ?? []).filter((m) => m.type === type);
		return (
			<Card
				title={type === 'chat' ? t.chatModels : t.embeddingModels}
				actions={
					<button className="btn primary sm" onClick={() => setEdit({ type, format: 'openai-compatible', enabled: true, paramsText: '{}', schemaText: type === 'chat' ? CHAT_SCHEMA_EXAMPLE : EMBED_SCHEMA_EXAMPLE })}>
						+ {t.addModel}
					</button>
				}
			>
				<p className="muted sm">{type === 'chat' ? t.fallbackHint : t.embedHint}</p>
				{list.length ? (
					<table className="tbl">
						<thead>
							<tr>
								<th>{t.priority}</th>
								<th>{t.providerName}</th>
								<th>{t.modelName}</th>
								<th>{t.format}</th>
								{type === 'embedding' && <th>{t.dimensions}</th>}
								<th>{t.apiKey}</th>
								<th>{t.status}</th>
								<th>{t.actions}</th>
							</tr>
						</thead>
						<tbody>
							{list.map((m, i) => (
								<tr key={m.id} className={m.enabled ? '' : 'dim'}>
									<td className="nowrap">
										<b>{i + 1}</b>{' '}
										<button className="btn ghost xs" disabled={i === 0} onClick={() => move(type, list, i, -1)} aria-label={t.moveUp}>
											↑
										</button>
										<button className="btn ghost xs" disabled={i === list.length - 1} onClick={() => move(type, list, i, 1)} aria-label={t.moveDown}>
											↓
										</button>
									</td>
									<td>
										<b>{m.name}</b>
										<div className="xs muted ellipsis">{m.endpoint}</div>
									</td>
									<td>{m.model}</td>
									<td>
										<Badge>{m.format}</Badge>
									</td>
									{type === 'embedding' && <td>{m.dimensions ?? '—'}</td>}
									<td className="mono xs">{m.api_key || '—'}</td>
									<td>
										<button className={`btn xs ${m.enabled ? 'okb' : ''}`} onClick={() => toggle(m)}>
											{m.enabled ? t.enabled : t.disabled}
										</button>
									</td>
									<td className="nowrap">
										<button className="btn sm" onClick={() => test(m)}>
											{t.test}
										</button>{' '}
										<button className="btn sm" onClick={() => setEdit({ ...m, api_key_input: m.api_key, schemaText: m.schema ? JSON.stringify(m.schema, null, 2) : type === 'chat' ? CHAT_SCHEMA_EXAMPLE : EMBED_SCHEMA_EXAMPLE, paramsText: JSON.stringify(m.params ?? {}, null, 2) })}>
											{t.edit}
										</button>{' '}
										<button className="btn sm danger" onClick={() => del(m)}>
											{t.delete}
										</button>
										<TestResult r={tests[m.id]} />
									</td>
								</tr>
							))}
						</tbody>
					</table>
				) : (
					<p className="muted">{t.noModels}</p>
				)}
			</Card>
		);
	};

	return (
		<div className="stack">
			{section('chat')}
			{section('embedding')}
			{edit && (
				<ModelForm
					draft={edit}
					onClose={() => setEdit(null)}
					onSaved={() => {
						setEdit(null);
						toast(t.saved);
						reload();
					}}
				/>
			)}
		</div>
	);
}

function TestResult({ r }: { r: any }) {
	const { t } = useApp();
	if (!r) return null;
	if (r.running) return <div className="xs muted">…</div>;
	return (
		<div className={`xs ${r.ok ? 'ok-text' : 'err-text'}`}>
			{r.ok ? `${t.testOk} · ${r.type === 'embedding' ? `${r.dimensions} dims` : `"${String(r.reply).slice(0, 40)}"`} · ${r.ms} ms` : `${t.testFailed}: ${String(r.error).slice(0, 200)}`}
		</div>
	);
}

function ModelForm({ draft, onClose, onSaved }: { draft: Draft; onClose: () => void; onSaved: () => void }) {
	const { t, tenant, toast } = useApp();
	const [d, setD] = useState<Draft>(draft);
	const [testR, setTestR] = useState<any>(null);
	const set = (k: keyof Draft, v: unknown) => setD((x) => ({ ...x, [k]: v }));
	const body = () => {
		let params = {};
		let schema: unknown = undefined;
		try {
			params = JSON.parse(d.paramsText || '{}');
		} catch {
			throw new Error('params: invalid JSON');
		}
		if (d.format === 'custom') {
			try {
				schema = JSON.parse(d.schemaText || '{}');
			} catch {
				throw new Error('schema: invalid JSON');
			}
		}
		const b: Record<string, unknown> = { type: d.type, name: d.name, endpoint: d.endpoint, model: d.model ?? '', format: d.format, schema, params, enabled: d.enabled !== false };
		if (d.type === 'embedding') b.dimensions = d.dimensions ? Number(d.dimensions) : null;
		if (d.api_key_input !== draft.api_key || !draft.id) b.api_key = d.api_key_input ?? '';
		return b;
	};
	const save = async () => {
		try {
			if (d.id) await api(`/tenants/${tenant!.id}/models/${d.id}`, { method: 'PATCH', json: body() });
			else await api(`/tenants/${tenant!.id}/models`, { method: 'POST', json: body() });
			onSaved();
		} catch (e) {
			toast((e as Error).message, 'err');
		}
	};
	const testDraft = async () => {
		try {
			setTestR({ running: true });
			// Tests the unsaved form; an unchanged key means "use the stored key" (it never comes back to the browser).
			setTestR(await api(`/tenants/${tenant!.id}/models/test`, { method: 'POST', json: { ...body(), id: d.id } }));
		} catch (e) {
			setTestR({ ok: false, error: (e as Error).message });
		}
	};
	return (
		<Modal title={`${d.id ? t.edit : t.addModel} · ${d.type === 'chat' ? t.chatModels : t.embeddingModels}`} onClose={onClose} wide>
			<div className="grid2">
				<Field label={t.providerName}>
					<input value={d.name ?? ''} onChange={(e) => set('name', e.target.value)} placeholder="my-provider" />
				</Field>
				<Field label={t.modelName}>
					<input value={d.model ?? ''} onChange={(e) => set('model', e.target.value)} placeholder="model-id" />
				</Field>
				<Field label={t.endpoint}>
					<input value={d.endpoint ?? ''} onChange={(e) => set('endpoint', e.target.value)} placeholder="https://api.example.com/v1" />
				</Field>
				<Field label={t.apiKey} hint={t.apiKeyHint}>
					<input type="password" autoComplete="off" value={d.api_key_input ?? ''} onChange={(e) => set('api_key_input', e.target.value)} placeholder="${MY_PROVIDER_KEY}" />
				</Field>
				<Field label={t.format}>
					<select value={d.format} onChange={(e) => set('format', e.target.value)}>
						<option value="openai-compatible">openai-compatible</option>
						<option value="custom">custom (JSON template + JSON path)</option>
					</select>
				</Field>
				{d.type === 'embedding' && (
					<Field label={t.dimensions}>
						<input type="number" value={d.dimensions ?? ''} onChange={(e) => set('dimensions', e.target.value)} placeholder="384 / 768 / 1536" />
					</Field>
				)}
			</div>
			{d.format === 'custom' && (
				<Field label={t.customSchema} hint={t.customSchemaHint}>
					<textarea className="mono" rows={12} value={d.schemaText} onChange={(e) => set('schemaText', e.target.value)} />
				</Field>
			)}
			<Field label={t.params} hint={t.paramsHint}>
				<textarea className="mono" rows={4} value={d.paramsText} onChange={(e) => set('paramsText', e.target.value)} />
			</Field>
			<div className="row between">
				<div>
					<button className="btn" onClick={testDraft}>
						{t.test}
					</button>
					<TestResult r={testR} />
				</div>
				<div className="row gap">
					<button className="btn" onClick={onClose}>
						{t.cancel}
					</button>
					<button className="btn primary" onClick={save}>
						{t.save}
					</button>
				</div>
			</div>
		</Modal>
	);
}
