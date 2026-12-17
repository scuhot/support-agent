import { useEffect, useState } from 'react';
import { api, download } from '../api';
import { Badge, Card, CopyBtn, Field, fmtTime, Modal, useApp, useLoad } from '../ui';

export function Settings() {
	const { tenant } = useApp();
	return (
		<div className="stack">
			<TenantsCard />
			{tenant && (
				<>
					<KeysCard />
					<TenantSettings key={tenant.id} />
					<YamlCard />
				</>
			)}
		</div>
	);
}

function TenantsCard() {
	const { t, tenants, reloadTenants, setTenantId, toast, tenant } = useApp();
	const [id, setId] = useState('');
	const [name, setName] = useState('');
	const [created, setCreated] = useState<{ secret?: string; widget?: string } | null>(null);
	const create = async () => {
		try {
			const r = await api<{ tenant: { id: string }; keys: { secret: string; widget: string } }>('/tenants', { method: 'POST', json: { id, name } });
			await reloadTenants();
			setTenantId(r.tenant.id);
			setCreated(r.keys);
			setId('');
			setName('');
		} catch (e) {
			toast((e as Error).message, 'err');
		}
	};
	return (
		<Card title={t.tenants}>
			<table className="tbl">
				<thead>
					<tr>
						<th>{t.tenantId}</th>
						<th>{t.name}</th>
						<th>KB</th>
						<th />
					</tr>
				</thead>
				<tbody>
					{tenants.map((x) => (
						<tr key={x.id} className={tenant?.id === x.id ? 'sel' : ''}>
							<td className="mono">{x.id}</td>
							<td>{x.name}</td>
							<td className="xs muted">v{x.kb_version}</td>
							<td className="nowrap">
								<button className="btn sm" onClick={() => setTenantId(x.id)}>
									✓
								</button>{' '}
								<button
									className="btn sm danger"
									onClick={async () => {
										if (!confirm(`${t.confirmDelete} (${x.id})`)) return;
										await api(`/tenants/${x.id}`, { method: 'DELETE' });
										reloadTenants();
									}}
								>
									{t.delete}
								</button>
							</td>
						</tr>
					))}
				</tbody>
			</table>
			<div className="row gap wrap" style={{ marginTop: 12 }}>
				<input placeholder={`${t.tenantId} (acme-corp)`} value={id} onChange={(e) => setId(e.target.value.toLowerCase())} />
				<input placeholder={t.name} value={name} onChange={(e) => setName(e.target.value)} />
				<button className="btn primary" disabled={!id} onClick={create}>
					{t.newTenant}
				</button>
			</div>
			{created && (
				<Modal title={t.apiKeys} onClose={() => setCreated(null)}>
					<p className="warn-text">{t.keyOnce}</p>
					{Object.entries(created).map(([k, v]) => (
						<div key={k} className="row gap keyline">
							<b>{k === 'secret' ? t.scopeFull : t.scopeWidget}</b>
							<code className="mono xs">{v}</code>
							<CopyBtn text={v!} />
						</div>
					))}
				</Modal>
			)}
		</Card>
	);
}

function KeysCard() {
	const { t, tenant, lang } = useApp();
	const [keys, reload] = useLoad<any[]>(async () => (await api<{ data: any[] }>(`/tenants/${tenant!.id}/keys`)).data, [tenant?.id]);
	const [name, setName] = useState('');
	const [scope, setScope] = useState<'full' | 'widget'>('full');
	const [shown, setShown] = useState<string | null>(null);
	return (
		<Card title={t.apiKeys}>
			<table className="tbl">
				<thead>
					<tr>
						<th>{t.name}</th>
						<th>{t.scope}</th>
						<th>Prefix</th>
						<th>{t.created}</th>
						<th>{t.lastUsed}</th>
						<th />
					</tr>
				</thead>
				<tbody>
					{(keys ?? []).map((k) => (
						<tr key={k.id} className={k.revoked ? 'dim' : ''}>
							<td>{k.name}</td>
							<td>
								<Badge kind={k.scope === 'full' ? 'warn' : 'muted'}>{k.scope === 'full' ? t.scopeFull : t.scopeWidget}</Badge>
							</td>
							<td className="mono xs">{k.prefix}…</td>
							<td className="sm">{fmtTime(k.created_at, lang)}</td>
							<td className="sm">{fmtTime(k.last_used_at, lang)}</td>
							<td>
								{k.revoked ? (
									<span className="xs muted">{t.revoked}</span>
								) : (
									<button
										className="btn sm danger"
										onClick={async () => {
											if (!confirm(t.confirmDelete)) return;
											await api(`/tenants/${tenant!.id}/keys/${k.id}`, { method: 'DELETE' });
											reload();
										}}
									>
										{t.revoke}
									</button>
								)}
							</td>
						</tr>
					))}
				</tbody>
			</table>
			<div className="row gap wrap" style={{ marginTop: 12 }}>
				<input placeholder={t.name} value={name} onChange={(e) => setName(e.target.value)} />
				<select value={scope} onChange={(e) => setScope(e.target.value as 'full' | 'widget')}>
					<option value="full">{t.scopeFull}</option>
					<option value="widget">{t.scopeWidget}</option>
				</select>
				<button
					className="btn primary"
					onClick={async () => {
						const r = await api<{ key: string }>(`/tenants/${tenant!.id}/keys`, { method: 'POST', json: { name, scope } });
						setShown(r.key);
						setName('');
						reload();
					}}
				>
					{t.newKey}
				</button>
			</div>
			{shown && (
				<Modal title={t.newKey} onClose={() => setShown(null)}>
					<p className="warn-text">{t.keyOnce}</p>
					<div className="row gap keyline">
						<code className="mono xs">{shown}</code>
						<CopyBtn text={shown} />
					</div>
				</Modal>
			)}
		</Card>
	);
}

function num(v: string) {
	return v === '' ? '' : Number(v);
}

function TenantSettings() {
	const { t, tenant, toast, reloadTenants } = useApp();
	const [s, setS] = useState<any>(structuredClone(tenant!.settings));
	const [name, setName] = useState(tenant!.name);
	const [secrets, setSecrets] = useState<Record<string, string>>({ ...tenant!.secrets });
	useEffect(() => {
		setS(structuredClone(tenant!.settings));
		setSecrets({ ...tenant!.secrets });
	}, [tenant]);
	const set = (sec: string, k: string, v: unknown) => setS((x: any) => ({ ...x, [sec]: { ...x[sec], [k]: v } }));
	const save = async () => {
		try {
			const changed: Record<string, string> = {};
			for (const [k, v] of Object.entries(secrets)) if (v !== tenant!.secrets[k]) changed[k] = v;
			const settings = { ...s, email: { ...s.email, addresses: typeof s.email.addresses === 'string' ? s.email.addresses.split(/\s+/).filter(Boolean) : s.email.addresses } };
			if (settings.chat.auto_handoff_sentiment === '') settings.chat.auto_handoff_sentiment = null;
			await api(`/tenants/${tenant!.id}`, { method: 'PATCH', json: { name, settings, secrets: changed } });
			await reloadTenants();
			toast(t.saved);
		} catch (e) {
			toast((e as Error).message, 'err');
		}
	};
	const saveBtn = (
		<button className="btn primary sm" onClick={save}>
			{t.save}
		</button>
	);
	const N = (sec: string, k: string, label: string, step = 1) => (
		<Field label={label}>
			<input type="number" step={step} value={s[sec][k] ?? ''} onChange={(e) => set(sec, k, num(e.target.value))} />
		</Field>
	);
	const S = (k: string, label: string) => (
		<Field label={label} hint={secrets[k] ? `${t.secretSet}: ${secrets[k]}` : undefined}>
			<input type="password" autoComplete="off" value={secrets[k] ?? ''} onChange={(e) => setSecrets((x) => ({ ...x, [k]: e.target.value }))} placeholder="${ENV_VAR} or value" />
		</Field>
	);
	return (
		<>
			<div className="grid2">
				<Card title={t.kbSettings} actions={saveBtn}>
					<Field label={t.name}>
						<input value={name} onChange={(e) => setName(e.target.value)} />
					</Field>
					<div className="grid2">
						{N('knowledge_base', 'chunk_size', t.chunkSize)}
						{N('knowledge_base', 'chunk_overlap', t.chunkOverlap)}
						{N('knowledge_base', 'similarity_threshold', t.similarityThreshold, 0.01)}
						{N('knowledge_base', 'max_context_documents', t.maxContext)}
						{N('knowledge_base', 'max_documents', t.maxDocuments)}
						{N('knowledge_base', 'max_chunks', t.maxChunks)}
					</div>
					<h4>{t.vectorBackend}</h4>
					<div className="grid2">
						<Field label={t.backend} hint={tenant!.vector_backend ? `→ ${tenant!.vector_backend}` : undefined}>
							<select value={s.vector.backend} onChange={(e) => set('vector', 'backend', e.target.value)}>
								<option value="auto">auto (Vectorize if bound, else D1)</option>
								<option value="vectorize">Cloudflare Vectorize</option>
								<option value="pinecone">Pinecone</option>
								<option value="d1">D1 brute-force (small KBs)</option>
							</select>
						</Field>
						{s.vector.backend === 'pinecone' && (
							<>
								<Field label={t.pineconeHost}>
									<input value={s.vector.pinecone_host} onChange={(e) => set('vector', 'pinecone_host', e.target.value)} placeholder="index-xxxx.svc.region.pinecone.io" />
								</Field>
								<Field label={t.pineconeNs}>
									<input value={s.vector.pinecone_namespace} onChange={(e) => set('vector', 'pinecone_namespace', e.target.value)} placeholder={tenant!.id} />
								</Field>
								{S('pinecone_api_key', t.pineconeKey)}
							</>
						)}
					</div>
					<h4>{t.rateLimits}</h4>
					<div className="grid2">
						{N('rate_limit', 'per_minute', t.perMinute)}
						{N('rate_limit', 'widget_per_minute', t.widgetPerMinute)}
					</div>
				</Card>
				<Card title={t.chatSettings} actions={saveBtn}>
					<Field label={t.systemPrompt}>
						<textarea rows={5} value={s.chat.system_prompt} onChange={(e) => set('chat', 'system_prompt', e.target.value)} />
					</Field>
					<div className="grid2">
						{N('chat', 'temperature', t.temperature, 0.1)}
						{N('chat', 'max_tokens', t.maxTokens)}
						{N('chat', 'history_messages', t.history)}
						{N('chat', 'cache_ttl', t.cacheTtl)}
						<Field label={t.sentimentMode}>
							<select value={s.chat.sentiment} onChange={(e) => set('chat', 'sentiment', e.target.value)}>
								<option value="lexicon">{t.sentimentLexicon}</option>
								<option value="llm">{t.sentimentLlm}</option>
								<option value="off">{t.off}</option>
							</select>
						</Field>
						<Field label={t.autoHandoff}>
							<input type="number" step={0.1} min={-1} max={1} value={s.chat.auto_handoff_sentiment ?? ''} onChange={(e) => set('chat', 'auto_handoff_sentiment', num(e.target.value))} />
						</Field>
					</div>
					<Field label={t.handoffMessage}>
						<textarea rows={2} value={s.chat.handoff_message} onChange={(e) => set('chat', 'handoff_message', e.target.value)} />
					</Field>
				</Card>
			</div>
			<div className="grid2">
				<Card title={t.slack} actions={saveBtn}>
					<div className="grid2">
						<Field label={t.slackMode}>
							<select value={s.slack.mode} onChange={(e) => set('slack', 'mode', e.target.value)}>
								<option value="off">{t.slackOff}</option>
								<option value="webhook">{t.slackWebhook}</option>
								<option value="bot">{t.slackBot}</option>
							</select>
						</Field>
						{s.slack.mode === 'bot' && (
							<Field label={t.slackChannel}>
								<input value={s.slack.channel} onChange={(e) => set('slack', 'channel', e.target.value)} placeholder="C0123456789" />
							</Field>
						)}
						{s.slack.mode === 'webhook' && S('slack_webhook_url', t.slackWebhookUrl)}
						{s.slack.mode === 'bot' && S('slack_bot_token', t.slackBotToken)}
						{s.slack.mode === 'bot' && S('slack_signing_secret', t.slackSigning)}
					</div>
					{s.slack.mode === 'bot' && (
						<>
							<label className="check">
								<input type="checkbox" checked={s.slack.answer_mentions} onChange={(e) => set('slack', 'answer_mentions', e.target.checked)} /> {t.answerMentions}
							</label>
							<Field label={t.eventsUrl}>
								<div className="row gap">
									<code className="mono xs grow">{`${location.origin}/slack/events/${tenant!.id}`}</code>
									<CopyBtn text={`${location.origin}/slack/events/${tenant!.id}`} />
								</div>
							</Field>
						</>
					)}
					{s.slack.mode !== 'off' && (
						<button
							className="btn sm"
							onClick={async () => {
								try {
									await api(`/tenants/${tenant!.id}/slack/test`, { method: 'POST' });
									toast('Slack ✓');
								} catch (e) {
									toast((e as Error).message, 'err');
								}
							}}
						>
							{t.sendTest}
						</button>
					)}
				</Card>
				<Card title={t.email} actions={saveBtn}>
					<label className="check">
						<input type="checkbox" checked={s.email.enabled} onChange={(e) => set('email', 'enabled', e.target.checked)} /> {t.emailEnabled}
					</label>
					<Field label={t.emailAddresses} hint={t.emailHint}>
						<textarea rows={2} value={Array.isArray(s.email.addresses) ? s.email.addresses.join('\n') : s.email.addresses} onChange={(e) => set('email', 'addresses', e.target.value)} placeholder="support@example.com" />
					</Field>
					<div className="grid2">
						<Field label={t.fromName}>
							<input value={s.email.from_name} onChange={(e) => set('email', 'from_name', e.target.value)} />
						</Field>
						<Field label={t.signature}>
							<input value={s.email.signature} onChange={(e) => set('email', 'signature', e.target.value)} />
						</Field>
					</div>
				</Card>
			</div>
		</>
	);
}

function YamlCard() {
	const { t, tenant, toast, reloadTenants } = useApp();
	const [text, setText] = useState('');
	const load = async () => {
		const r = await api<Response>(`/tenants/${tenant!.id}/config.yaml`, { raw: true });
		setText(await r.text());
	};
	return (
		<Card
			title={t.yaml}
			actions={
				<>
					<button className="btn sm" onClick={load}>
						{t.view}
					</button>
					<button className="btn sm" onClick={() => download(`/tenants/${tenant!.id}/config.yaml`, `${tenant!.id}.yaml`)}>
						{t.exportYaml}
					</button>
				</>
			}
		>
			<p className="muted sm">{t.yamlHint}</p>
			<textarea className="mono" rows={14} value={text} onChange={(e) => setText(e.target.value)} placeholder="tenant:\n  id: acme-corp\n  name: Acme" />
			<div className="row gap" style={{ marginTop: 8 }}>
				<input
					type="file"
					accept=".yaml,.yml"
					onChange={async (e) => {
						const f = e.target.files?.[0];
						if (f) setText(await f.text());
					}}
				/>
				<span className="grow" />
				<button
					className="btn"
					onClick={async () => {
						try {
							const r = await api('/config/validate', { method: 'POST', body: text, headers: { 'content-type': 'application/yaml' } });
							toast(`✓ ${r.tenant}: ${r.chat_models} chat, ${r.embedding_models} embedding`);
						} catch (e) {
							toast((e as Error).message, 'err');
						}
					}}
				>
					{t.validate}
				</button>
				<button
					className="btn primary"
					onClick={async () => {
						try {
							const r = await api('/config/import', { method: 'POST', body: text, headers: { 'content-type': 'application/yaml' } });
							await reloadTenants();
							toast(`✓ ${r.tenant}: ${r.models.map((m: any) => `${m.name} ${m.action}`).join(', ') || 'settings'}`);
						} catch (e) {
							toast((e as Error).message, 'err');
						}
					}}
				>
					{t.importYaml}
				</button>
			</div>
		</Card>
	);
}
