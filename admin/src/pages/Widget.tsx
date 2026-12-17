import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import { Card, CopyBtn, Field, useApp } from '../ui';

export function WidgetPage() {
	const { t, tenant, toast, reloadTenants } = useApp();
	const [w, setW] = useState<any>(tenant!.settings.widget);
	const [key, setKey] = useState<string>(() => sessionStorage.getItem(`sa.widgetkey.${tenant!.id}`) || '');
	const [previewTheme, setPreviewTheme] = useState<'light' | 'dark'>('light');
	useEffect(() => setW(tenant!.settings.widget), [tenant]);
	const set = (k: string, v: unknown) => setW((x: any) => ({ ...x, [k]: v }));
	const origin = location.origin;

	const save = async () => {
		try {
			await api(`/tenants/${tenant!.id}`, { method: 'PATCH', json: { settings: { widget: { ...w, allowed_origins: typeof w.allowed_origins === 'string' ? w.allowed_origins.split(/\n+/).map((s: string) => s.trim()).filter(Boolean) : w.allowed_origins } } } });
			await reloadTenants();
			toast(t.saved);
		} catch (e) {
			toast((e as Error).message, 'err');
		}
	};
	const newKey = async () => {
		const r = await api<{ key: string }>(`/tenants/${tenant!.id}/keys`, { method: 'POST', json: { name: 'widget (admin)', scope: 'widget' } });
		setKey(r.key);
		sessionStorage.setItem(`sa.widgetkey.${tenant!.id}`, r.key);
		toast(t.keyOnce);
	};

	const snippet = `<script src="${origin}/widget/v1.js"
  data-api-key="${key || 'sa_pk_…'}"
  data-tenant="${tenant!.id}"
  data-theme="${w.theme}"
  data-position="${w.position}"
  data-welcome="${String(w.welcome_message).replace(/"/g, '&quot;')}"
  data-configuration="${origin}/config/${tenant!.id}"
  async></script>`;

	const previewUrl = useMemo(() => {
		const p = new URLSearchParams({ tenant: tenant!.id, primary: w.primary_color, position: w.position, theme: w.theme, welcome: w.welcome_message, title: w.title, logo: w.logo_url || '', host: previewTheme, open: '1', lang: w.language === 'auto' ? '' : w.language });
		if (key) p.set('key', key);
		else p.set('preview', '1');
		return `/demo.html?${p}`;
	}, [w, key, previewTheme, tenant]);

	return (
		<div className="grid2 widget-page">
			<div className="stack">
				<Card title={t.appearance} actions={<button className="btn primary sm" onClick={save}>{t.save}</button>}>
					<div className="grid2">
						<Field label={t.position}>
							<select value={w.position} onChange={(e) => set('position', e.target.value)}>
								{['bottom-right', 'bottom-left', 'top-right', 'top-left'].map((p) => (
									<option key={p}>{p}</option>
								))}
							</select>
						</Field>
						<Field label={t.primaryColor}>
							<div className="row gap">
								<input type="color" value={w.primary_color} onChange={(e) => set('primary_color', e.target.value)} />
								<input value={w.primary_color} onChange={(e) => set('primary_color', e.target.value)} />
							</div>
						</Field>
						<Field label={t.widgetTitle}>
							<input value={w.title} onChange={(e) => set('title', e.target.value)} />
						</Field>
						<Field label={t.logoUrl}>
							<input value={w.logo_url} onChange={(e) => set('logo_url', e.target.value)} placeholder="https://…/logo.png" />
						</Field>
						<Field label={t.theme}>
							<select value={w.theme} onChange={(e) => set('theme', e.target.value)}>
								<option value="auto">auto (host page / prefers-color-scheme)</option>
								<option value="light">light</option>
								<option value="dark">dark</option>
							</select>
						</Field>
						<Field label={t.language}>
							<select value={w.language} onChange={(e) => set('language', e.target.value)}>
								<option value="auto">auto</option>
								<option value="en">English</option>
								<option value="zh-TW">正體中文</option>
							</select>
						</Field>
					</div>
					<Field label={t.welcome}>
						<textarea rows={2} value={w.welcome_message} onChange={(e) => set('welcome_message', e.target.value)} />
					</Field>
					<label className="check">
						<input type="checkbox" checked={w.require_consent} onChange={(e) => set('require_consent', e.target.checked)} /> {t.requireConsent}
					</label>
					<label className="check">
						<input type="checkbox" checked={w.handoff_enabled} onChange={(e) => set('handoff_enabled', e.target.checked)} /> {t.handoffEnabled}
					</label>
					<Field label={t.allowedOrigins}>
						<textarea rows={2} value={Array.isArray(w.allowed_origins) ? w.allowed_origins.join('\n') : w.allowed_origins} onChange={(e) => set('allowed_origins', e.target.value)} placeholder="https://www.example.com" />
					</Field>
				</Card>
				<Card title={t.embedSnippet} actions={<CopyBtn text={snippet} />}>
					<div className="row gap">
						<span className="muted sm">{t.widgetKey}:</span>
						{key ? <code className="mono xs">{key}</code> : <span className="muted xs">—</span>}
						<button className="btn sm" onClick={newKey}>
							{t.createWidgetKey}
						</button>
					</div>
					<pre className="code">{snippet}</pre>
				</Card>
			</div>
			<Card
				title={t.preview}
				actions={
					<div className="row gap">
						<button className={`btn sm ${previewTheme === 'light' ? 'primary' : ''}`} onClick={() => setPreviewTheme('light')}>
							☀
						</button>
						<button className={`btn sm ${previewTheme === 'dark' ? 'primary' : ''}`} onClick={() => setPreviewTheme('dark')}>
							☾
						</button>
					</div>
				}
			>
				<iframe key={previewUrl} className="preview" src={previewUrl} title={t.preview} />
			</Card>
		</div>
	);
}
