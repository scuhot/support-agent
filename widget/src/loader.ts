// Support Agent widget loader (/widget/v1.js). Tiny: renders the launcher in a Shadow DOM, syncs the theme with the
// host page, and lazy-loads the chat panel (/widget/v1-panel.js) on the first click. Stores nothing by itself.
import type { PanelController, Theme, WidgetConfig } from './types';

(() => {
	if ((window as unknown as { __saLoaded?: boolean }).__saLoaded) return;
	(window as unknown as { __saLoaded?: boolean }).__saLoaded = true;

	const script = (document.currentScript as HTMLScriptElement | null) || (document.querySelector('script[src*="/widget/v1.js"]') as HTMLScriptElement | null);
	const ds = (script?.dataset ?? {}) as Record<string, string | undefined>;
	const src = script?.src || location.href;
	const base = (ds.apiBase || new URL(src, location.href).origin).replace(/\/+$/, '');
	const navLang = (navigator.language || 'en').toLowerCase();
	const autoLang = /^zh-(tw|hk|mo|hant)/.test(navLang) ? 'zh-TW' : 'en';

	const cfg: WidgetConfig = {
		apiBase: base,
		apiKey: ds.apiKey || '',
		tenant: ds.tenant || '',
		theme: 'auto',
		position: 'bottom-right',
		primary: '#3b82f6',
		logo: '',
		title: 'Support',
		welcome: 'Hi! How can I help you today?',
		requireConsent: true,
		consent: '',
		handoff: true,
		lang: autoLang,
		preview: ds.preview === 'true',
	};
	// Explicit data-attributes always win over the remote /config values.
	const applyAttrs = () => {
		if (ds.theme === 'light' || ds.theme === 'dark' || ds.theme === 'auto') cfg.theme = ds.theme;
		if (ds.position && /^(bottom|top)-(left|right)$/.test(ds.position)) cfg.position = ds.position as WidgetConfig['position'];
		if (ds.primaryColor) cfg.primary = ds.primaryColor;
		if (ds.logo) cfg.logo = ds.logo;
		if (ds.title) cfg.title = ds.title;
		if (ds.welcome) cfg.welcome = ds.welcome;
		if (ds.consent === 'granted' || ds.consent === 'none') cfg.consent = ds.consent;
		if (ds.lang === 'en' || ds.lang === 'zh-TW') cfg.lang = ds.lang;
		if (ds.handoff === 'false') cfg.handoff = false;
	};
	applyAttrs();

	// ---------------------------------------------------------------- DOM
	const hostEl = document.createElement('div');
	hostEl.id = 'support-agent-widget';
	hostEl.style.cssText = 'position:fixed;z-index:2147483000;inset:auto;width:0;height:0';
	const root = hostEl.attachShadow({ mode: 'open' });
	const style = document.createElement('style');
	style.textContent = `
:host{all:initial}
*{box-sizing:border-box}
.w{--p:${cfg.primary};--bg:#fff;--fg:#0f172a;--mut:#64748b;--bd:#e2e8f0;--soft:#f1f5f9;--bub:#f1f5f9;--sh:0 12px 40px rgba(15,23,42,.18);font:14px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans TC","PingFang TC","Microsoft JhengHei",sans-serif;color:var(--fg)}
.w[data-theme=dark]{--bg:#0f172a;--fg:#e2e8f0;--mut:#94a3b8;--bd:#1e293b;--soft:#1e293b;--bub:#1e293b;--sh:0 12px 40px rgba(0,0,0,.5)}
.l{position:fixed;width:56px;height:56px;border-radius:50%;border:0;cursor:pointer;background:var(--p);color:#fff;box-shadow:var(--sh);display:flex;align-items:center;justify-content:center;transition:transform .15s;padding:0;overflow:hidden}
.l:hover{transform:scale(1.06)}.l:focus-visible{outline:3px solid var(--p);outline-offset:3px}
.l img{width:100%;height:100%;object-fit:cover}.l svg{width:26px;height:26px}
.bottom-right .l{right:20px;bottom:20px}.bottom-left .l{left:20px;bottom:20px}.top-right .l{right:20px;top:20px}.top-left .l{left:20px;top:20px}
.open .l{transform:scale(.9)}
@media (max-width:640px){.open .l{display:none}}
`;
	const wrap = document.createElement('div');
	wrap.className = `w ${cfg.position}`;
	const btn = document.createElement('button');
	btn.className = 'l';
	btn.type = 'button';
	btn.setAttribute('aria-haspopup', 'dialog');
	btn.setAttribute('aria-expanded', 'false');
	const CHAT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>';
	const CLOSE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
	wrap.append(btn);
	root.append(style, wrap);

	// ---------------------------------------------------------------- theme sync
	let forced: 'light' | 'dark' | 'auto' | null = null;
	const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
	const hostTheme = (): Theme | null => {
		const de = document.documentElement;
		const b = document.body;
		for (const el of [de, b]) {
			if (!el) continue;
			const dt = (el.getAttribute('data-theme') || el.getAttribute('data-bs-theme') || el.getAttribute('data-color-scheme') || '').toLowerCase();
			if (dt.includes('dark')) return 'dark';
			if (dt.includes('light')) return 'light';
			if (el.classList.contains('dark') || el.classList.contains('theme-dark')) return 'dark';
			if (el.classList.contains('light') || el.classList.contains('theme-light')) return 'light';
		}
		const cs = getComputedStyle(de).colorScheme || '';
		if (cs === 'dark') return 'dark';
		if (cs === 'light') return 'light';
		return null;
	};
	const theme = (): Theme => {
		const t = forced || cfg.theme;
		if (t === 'light' || t === 'dark') return t;
		return hostTheme() || (mq?.matches ? 'dark' : 'light');
	};

	let panel: PanelController | null = null;
	let loading: Promise<void> | null = null;
	let isOpen = false;

	const render = () => {
		wrap.className = `w ${cfg.position}${isOpen ? ' open' : ''}`;
		wrap.setAttribute('data-theme', theme());
		wrap.style.setProperty('--p', cfg.primary);
		btn.innerHTML = isOpen ? CLOSE : cfg.logo ? '' : CHAT;
		if (!isOpen && cfg.logo) {
			const img = document.createElement('img');
			img.src = cfg.logo;
			img.alt = '';
			img.onerror = () => (btn.innerHTML = CHAT);
			btn.append(img);
		}
		btn.setAttribute('aria-label', isOpen ? (cfg.lang === 'zh-TW' ? '關閉對話' : 'Close chat') : cfg.lang === 'zh-TW' ? '開啟客服對話' : 'Open support chat');
		btn.setAttribute('aria-expanded', String(isOpen));
		panel?.update();
	};
	render();
	mq?.addEventListener?.('change', render);
	new MutationObserver(render).observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'data-bs-theme', 'data-color-scheme', 'style'] });
	const observeBody = () => document.body && new MutationObserver(render).observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme'] });
	if (document.body) observeBody();
	else document.addEventListener('DOMContentLoaded', observeBody);

	// ---------------------------------------------------------------- remote config (small JSON, no storage)
	const confUrl = ds.configuration || (cfg.tenant ? `${base}/config/${encodeURIComponent(cfg.tenant)}` : '');
	if (confUrl) {
		fetch(confUrl, { credentials: 'omit' })
			.then((r) => (r.ok ? r.json() : null))
			.then((j: { tenant?: string; widget?: Record<string, unknown> } | null) => {
				const w = j?.widget;
				if (!w) return;
				if (j?.tenant && !cfg.tenant) cfg.tenant = j.tenant;
				if (typeof w.position === 'string') cfg.position = w.position as WidgetConfig['position'];
				if (typeof w.primary_color === 'string') cfg.primary = w.primary_color;
				if (typeof w.logo_url === 'string') cfg.logo = w.logo_url;
				if (typeof w.title === 'string') cfg.title = w.title;
				if (typeof w.welcome_message === 'string') cfg.welcome = w.welcome_message;
				if (w.theme === 'light' || w.theme === 'dark' || w.theme === 'auto') cfg.theme = w.theme;
				if (typeof w.require_consent === 'boolean') cfg.requireConsent = w.require_consent;
				if (typeof w.handoff_enabled === 'boolean') cfg.handoff = w.handoff_enabled;
				if (w.language === 'en' || w.language === 'zh-TW') cfg.lang = w.language;
				applyAttrs();
				render();
			})
			.catch(() => {});
	}

	// ---------------------------------------------------------------- lazy panel
	const loadPanel = (): Promise<void> => {
		if (window.__supportAgentPanel) return Promise.resolve();
		if (!loading) {
			loading = new Promise((res, rej) => {
				const s = document.createElement('script');
				s.src = `${base}/widget/v1-panel.js`;
				s.async = true;
				s.onload = () => res();
				s.onerror = () => {
					loading = null;
					rej(new Error('panel failed to load'));
				};
				document.head.append(s);
			});
		}
		return loading;
	};

	const open = async () => {
		isOpen = true;
		render();
		try {
			await loadPanel();
			if (!panel && window.__supportAgentPanel) {
				panel = window.__supportAgentPanel.mount({ root, config: () => cfg, theme, close });
			}
			if (isOpen) panel?.open();
		} catch {
			isOpen = false;
			render();
		}
	};
	function close() {
		isOpen = false;
		panel?.close();
		render();
		btn.focus();
	}
	const toggle = () => (isOpen ? close() : open());
	btn.addEventListener('click', toggle);
	// Warm the panel when the visitor shows intent (hover/focus), still nothing before interaction.
	btn.addEventListener('pointerenter', () => loadPanel().catch(() => {}), { once: true });

	window.SupportAgent = {
		open,
		close,
		toggle,
		setConsent: (g: boolean) => {
			cfg.consent = g ? 'granted' : 'none';
			panel?.setConsent(g);
		},
		setTheme: (t) => {
			forced = t;
			render();
		},
	};

	const attach = () => document.body.append(hostEl);
	if (document.body) attach();
	else document.addEventListener('DOMContentLoaded', attach);
})();
