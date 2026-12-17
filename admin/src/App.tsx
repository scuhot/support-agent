import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ApiError, getToken, setToken, type Tenant } from './api';
import { LANG_LABEL, type Lang } from './i18n';
import { Ctx, dictFor, type AppCtx } from './ui';
import { Dashboard } from './pages/Dashboard';
import { Models } from './pages/Models';
import { Knowledge } from './pages/Knowledge';
import { Conversations } from './pages/Conversations';
import { WidgetPage } from './pages/Widget';
import { Settings } from './pages/Settings';

const PAGES = ['dashboard', 'models', 'knowledge', 'conversations', 'widget', 'settings'] as const;
type Page = (typeof PAGES)[number];
const ICONS: Record<Page, string> = { dashboard: '◧', models: '⚙', knowledge: '❏', conversations: '✉', widget: '◉', settings: '☰' };

function useHash(): [Page, string] {
	const parse = () => {
		const [p, ...rest] = location.hash.replace(/^#\/?/, '').split('/');
		return [(PAGES.includes(p as Page) ? p : 'dashboard') as Page, rest.join('/')] as [Page, string];
	};
	const [v, setV] = useState(parse);
	useEffect(() => {
		const f = () => setV(parse());
		window.addEventListener('hashchange', f);
		return () => window.removeEventListener('hashchange', f);
	}, []);
	return v;
}

export function App() {
	const [lang, setLang] = useState<Lang>(() => (localStorage.getItem('sa.admin.lang') as Lang) || (/^zh-(tw|hk|hant)/i.test(navigator.language) ? 'zh-TW' : 'en'));
	const [dark, setDark] = useState(() => (localStorage.getItem('sa.admin.theme') ?? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark');
	const [authed, setAuthed] = useState<'unknown' | 'yes' | 'no'>('unknown');
	const [who, setWho] = useState<{ via: string; email?: string; vectorize?: boolean } | null>(null);
	const [tenants, setTenants] = useState<Tenant[]>([]);
	const [tenantId, setTenantIdState] = useState(() => localStorage.getItem('sa.admin.tenant') || '');
	const [toasts, setToasts] = useState<{ id: number; msg: string; kind: string }[]>([]);
	const [page, sub] = useHash();
	const t = dictFor(lang);

	useEffect(() => {
		document.documentElement.lang = lang;
		localStorage.setItem('sa.admin.lang', lang);
	}, [lang]);
	useEffect(() => {
		document.documentElement.dataset.theme = dark ? 'dark' : 'light';
		localStorage.setItem('sa.admin.theme', dark ? 'dark' : 'light');
	}, [dark]);

	const toast = useCallback((msg: string, kind: 'ok' | 'err' = 'ok') => {
		const id = Date.now() + Math.random();
		setToasts((x) => [...x, { id, msg, kind }]);
		setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), kind === 'err' ? 6000 : 2500);
	}, []);

	const reloadTenants = useCallback(async () => {
		const r = await api<{ data: Tenant[] }>('/tenants');
		setTenants(r.data);
	}, []);

	const check = useCallback(async () => {
		try {
			setWho(await api('/me'));
			setAuthed('yes');
			await reloadTenants();
		} catch (e) {
			setAuthed(e instanceof ApiError && (e.status === 401 || e.status === 503) ? 'no' : 'no');
		}
	}, [reloadTenants]);
	useEffect(() => {
		check();
	}, [check]);

	const setTenantId = (id: string) => {
		setTenantIdState(id);
		localStorage.setItem('sa.admin.tenant', id);
	};
	const tenant = useMemo(() => tenants.find((x) => x.id === tenantId) || tenants[0] || null, [tenants, tenantId]);
	const ctx: AppCtx = { t, lang, tenant, tenants, reloadTenants, setTenantId, toast };

	if (authed === 'unknown') return <div className="center muted">{t.loading}</div>;
	if (authed === 'no') return <Login t={t} lang={lang} setLang={setLang} onDone={check} />;

	return (
		<Ctx.Provider value={ctx}>
			<div className="shell">
				<aside className="side">
					<div className="brand">
						<span className="logo">💬</span>
						<b>{t.appName}</b>
					</div>
					<nav>
						{PAGES.map((p) => (
							<a key={p} href={`#/${p}`} className={page === p ? 'on' : ''}>
								<span className="ic">{ICONS[p]}</span>
								{t[p]}
							</a>
						))}
					</nav>
					<div className="side-foot">
						<select value={lang} onChange={(e) => setLang(e.target.value as Lang)} aria-label="language">
							{(Object.keys(LANG_LABEL) as Lang[]).map((l) => (
								<option key={l} value={l}>
									{LANG_LABEL[l]}
								</option>
							))}
						</select>
						<button className="btn ghost sm" onClick={() => setDark(!dark)} aria-label="theme">
							{dark ? '☀' : '☾'}
						</button>
						{who?.via === 'token' && (
							<button
								className="btn ghost sm"
								onClick={() => {
									setToken('');
									setAuthed('no');
								}}
							>
								{t.signOut}
							</button>
						)}
					</div>
				</aside>
				<main className="main">
					<header className="top">
						<h1>{t[page]}</h1>
						<div className="row gap">
							{who?.email && <span className="muted sm">{who.email}</span>}
							<label className="row gap sm">
								<span className="muted">{t.tenant}</span>
								<select value={tenant?.id ?? ''} onChange={(e) => setTenantId(e.target.value)}>
									{tenants.map((x) => (
										<option key={x.id} value={x.id}>
											{x.name} ({x.id})
										</option>
									))}
								</select>
							</label>
						</div>
					</header>
					<div className="content">
						{!tenant && page !== 'settings' ? (
							<div className="card">
								<div className="card-b">
									{t.noTenants} <a href="#/settings">{t.settings} →</a>
								</div>
							</div>
						) : (
							<>
								{page === 'dashboard' && <Dashboard />}
								{page === 'models' && <Models />}
								{page === 'knowledge' && <Knowledge />}
								{page === 'conversations' && <Conversations selected={sub} />}
								{page === 'widget' && <WidgetPage />}
								{page === 'settings' && <Settings />}
							</>
						)}
					</div>
				</main>
				<div className="toasts">
					{toasts.map((x) => (
						<div key={x.id} className={`toast ${x.kind}`}>
							{x.msg}
						</div>
					))}
				</div>
			</div>
		</Ctx.Provider>
	);
}

function Login({ t, lang, setLang, onDone }: { t: ReturnType<typeof dictFor>; lang: Lang; setLang: (l: Lang) => void; onDone: () => void }) {
	const [v, setV] = useState(getToken());
	const [err, setErr] = useState('');
	return (
		<div className="center">
			<form
				className="card login"
				onSubmit={async (e) => {
					e.preventDefault();
					setToken(v.trim());
					try {
						await api('/me');
						onDone();
					} catch (x) {
						setErr((x as Error).message);
					}
				}}
			>
				<div className="card-b">
					<div className="brand big">
						<span className="logo">💬</span>
						<b>{t.appName}</b>
					</div>
					<p className="muted">{t.signInHint}</p>
					<label className="field">
						<span className="lbl">{t.adminToken}</span>
						<input type="password" value={v} onChange={(e) => setV(e.target.value)} autoFocus />
					</label>
					{err && <p className="err-text">{err}</p>}
					<div className="row between">
						<select value={lang} onChange={(e) => setLang(e.target.value as Lang)}>
							{(Object.keys(LANG_LABEL) as Lang[]).map((l) => (
								<option key={l} value={l}>
									{LANG_LABEL[l]}
								</option>
							))}
						</select>
						<button className="btn primary">{t.signIn}</button>
					</div>
				</div>
			</form>
		</div>
	);
}
