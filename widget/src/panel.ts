// Support Agent chat panel (/widget/v1-panel.js), loaded on the first launcher click.
// Streaming answers (SSE), citations, human handoff with agent-reply polling, GDPR consent before any storage.
import type { PanelController, PanelHost, PanelModule } from './types';

const T = {
	en: {
		online: 'AI assistant · usually instant',
		human: 'Connected to our team',
		placeholder: 'Type your message…',
		send: 'Send',
		close: 'Close',
		handoff: 'Talk to a human',
		handoffDone: "You're connected with our team. An agent will reply here.",
		consent: 'May we remember this conversation on this device (local storage) so you can continue later? Without consent nothing is stored and the chat ends when you leave.',
		accept: 'Allow',
		decline: 'No thanks',
		sources: 'Sources',
		error: 'Something went wrong. Please try again.',
		agent: 'Agent',
		preview: 'Preview mode: chat is disabled.',
		newChat: 'New conversation',
	},
	'zh-TW': {
		online: 'AI 助理・通常即時回覆',
		human: '已連線至客服團隊',
		placeholder: '輸入訊息…',
		send: '送出',
		close: '關閉',
		handoff: '轉接真人客服',
		handoffDone: '已為您轉接客服團隊，專員會在這裡回覆您。',
		consent: '是否允許我們在此裝置（本機儲存空間）記住這段對話，方便您之後繼續？若不同意，我們不會儲存任何資料，離開頁面後對話即結束。',
		accept: '允許',
		decline: '不用了',
		sources: '參考來源',
		error: '發生錯誤，請再試一次。',
		agent: '客服專員',
		preview: '預覽模式：已停用對話功能。',
		newChat: '新對話',
	},
};

interface Msg {
	id?: number;
	role: 'user' | 'assistant' | 'agent' | 'system';
	content: string;
	citations?: { index: number; title: string; source?: string }[];
	el?: HTMLElement;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Safe Markdown subset: escape first, then bold/italic/code/links/lists/citation markers. */
export function md(src: string): string {
	const inline = (s: string) =>
		s
			.replace(/`([^`]+)`/g, '<code>$1</code>')
			.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
			.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>')
			.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s"]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
			.replace(/(^|[\s(])(https?:\/\/[^\s<)"]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>')
			.replace(/\[(\d{1,2})\]/g, '<sup class="c">$1</sup>');
	return esc(src)
		.split(/\n{2,}/)
		.map((b) => {
			const lines = b.split('\n');
			if (lines.every((l) => /^\s*([-*]|\d+\.)\s+/.test(l))) {
				const tag = /^\s*\d+\./.test(lines[0]) ? 'ol' : 'ul';
				return `<${tag}>${lines.map((l) => `<li>${inline(l.replace(/^\s*([-*]|\d+\.)\s+/, ''))}</li>`).join('')}</${tag}>`;
			}
			return `<p>${lines.map(inline).join('<br>')}</p>`;
		})
		.join('');
}

const CSS = `
.pn{position:fixed;width:380px;height:min(620px,calc(100vh - 110px));background:var(--bg);color:var(--fg);border:1px solid var(--bd);border-radius:16px;box-shadow:var(--sh);display:flex;flex-direction:column;overflow:hidden;opacity:0;transform:translateY(8px) scale(.98);transition:opacity .16s,transform .16s;pointer-events:none}
.pn.on{opacity:1;transform:none;pointer-events:auto}
.bottom-right .pn{right:20px;bottom:88px}.bottom-left .pn{left:20px;bottom:88px}.top-right .pn{right:20px;top:88px}.top-left .pn{left:20px;top:88px}
.hd{display:flex;align-items:center;gap:10px;padding:12px 14px;background:var(--p);color:#fff}
.hd img{width:32px;height:32px;border-radius:50%;object-fit:cover;background:#fff}
.hd .tt{flex:1;min-width:0}.hd b{display:block;font-size:15px}.hd small{opacity:.9;font-size:12px}
.ib{background:transparent;border:0;color:inherit;cursor:pointer;padding:6px;border-radius:8px;display:flex}
.ib:hover{background:rgba(255,255,255,.18)}.ib svg{width:18px;height:18px}
.ms{flex:1;overflow-y:auto;padding:14px;display:flex;flex-direction:column;gap:10px;background:var(--bg)}
.m{max-width:85%;padding:9px 12px;border-radius:14px;word-wrap:break-word;overflow-wrap:anywhere}
.m p{margin:0 0 6px}.m p:last-child{margin:0}.m ul,.m ol{margin:4px 0;padding-left:20px}
.m code{background:rgba(127,127,127,.18);padding:1px 4px;border-radius:4px;font-size:12.5px}
.m a{color:inherit;text-decoration:underline}
.m.user{align-self:flex-end;background:var(--p);color:#fff;border-bottom-right-radius:4px}
.m.assistant,.m.agent{align-self:flex-start;background:var(--bub);border-bottom-left-radius:4px}
.m.agent{border:1px solid var(--p)}
.m .who{display:block;font-size:11px;font-weight:600;color:var(--p);margin-bottom:2px}
.m.system{align-self:center;background:transparent;color:var(--mut);font-size:12px;text-align:center;max-width:100%}
.c{color:var(--p);font-weight:600;font-size:10px;margin-left:1px}
.src{margin-top:6px;font-size:11.5px;color:var(--mut)}.src a{color:var(--mut)}
.dots{display:inline-flex;gap:3px}.dots i{width:6px;height:6px;border-radius:50%;background:var(--mut);animation:b 1s infinite}.dots i:nth-child(2){animation-delay:.15s}.dots i:nth-child(3){animation-delay:.3s}
@keyframes b{0%,80%,100%{opacity:.25}40%{opacity:1}}
.cs{margin:10px 14px 0;padding:10px 12px;border:1px solid var(--bd);border-radius:12px;background:var(--soft);font-size:12.5px;color:var(--fg)}
.cs div{display:flex;gap:8px;margin-top:8px;justify-content:flex-end}
.bt{border:1px solid var(--bd);background:var(--bg);color:var(--fg);border-radius:8px;padding:6px 12px;cursor:pointer;font:inherit;font-size:12.5px}
.bt.pr{background:var(--p);border-color:var(--p);color:#fff}
.ft{border-top:1px solid var(--bd);padding:10px;background:var(--bg)}
.row{display:flex;gap:8px;align-items:flex-end}
textarea{flex:1;resize:none;border:1px solid var(--bd);border-radius:12px;padding:9px 11px;font:inherit;color:var(--fg);background:var(--bg);max-height:120px;min-height:40px;outline:none}
textarea:focus{border-color:var(--p)}
.sd{width:40px;height:40px;border-radius:12px;border:0;background:var(--p);color:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;flex:none}
.sd:disabled{opacity:.5;cursor:default}.sd svg{width:18px;height:18px}
.hb{margin-top:8px;background:none;border:0;color:var(--mut);font:inherit;font-size:12px;cursor:pointer;text-decoration:underline;padding:0}
.hb:hover{color:var(--p)}
@media (max-width:640px){.pn{inset:0!important;width:100%;height:100%;height:100dvh;border-radius:0;border:0}}
@media (prefers-reduced-motion:reduce){.pn{transition:none}.dots i{animation:none}}
`;

const ICON_X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
const ICON_NEW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
const ICON_SEND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m22 2-7 20-4-9-9-4z"/><path d="M22 2 11 13"/></svg>';

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', html = ''): HTMLElementTagNameMap[K] {
	const e = document.createElement(tag);
	if (cls) e.className = cls;
	if (html) e.innerHTML = html;
	return e;
}

const mount = (host: PanelHost): PanelController => {
	const cfg = host.config;
	const t = () => T[cfg().lang] || T.en;
	const wrap = host.root.querySelector('.w') as HTMLElement;
	const style = h('style');
	style.textContent = CSS;
	host.root.append(style);

	const pn = h('div', 'pn');
	pn.setAttribute('role', 'dialog');
	pn.setAttribute('aria-modal', 'false');
	const hd = h('div', 'hd');
	const logo = h('img');
	logo.alt = '';
	const tt = h('div', 'tt');
	const title = h('b');
	const sub = h('small');
	tt.append(title, sub);
	const newBtn = h('button', 'ib', ICON_NEW);
	const closeBtn = h('button', 'ib', ICON_X);
	hd.append(logo, tt, newBtn, closeBtn);
	const ms = h('div', 'ms');
	ms.setAttribute('aria-live', 'polite');
	const cs = h('div', 'cs');
	const ft = h('div', 'ft');
	const row = h('div', 'row');
	const ta = h('textarea');
	ta.rows = 1;
	const sd = h('button', 'sd', ICON_SEND);
	row.append(ta, sd);
	const hb = h('button', 'hb');
	ft.append(row, hb);
	pn.append(hd, cs, ms, ft);
	wrap.append(pn);

	const storeKey = () => `sa:${cfg().tenant}:thread`;
	const consentKey = () => `sa:${cfg().tenant}:consent`;
	let consent: 'unknown' | 'granted' | 'denied' = 'unknown';
	const readConsent = () => {
		const c = cfg();
		if (c.consent === 'granted') return 'granted';
		if (c.consent === 'none') return 'denied';
		if (!c.requireConsent) return 'granted';
		try {
			return localStorage.getItem(consentKey()) === '1' ? 'granted' : 'unknown';
		} catch {
			return 'denied';
		}
	};
	consent = readConsent();
	const persist = () => {
		if (consent !== 'granted') return;
		try {
			if (threadId) localStorage.setItem(storeKey(), threadId);
			else localStorage.removeItem(storeKey());
		} catch {
			/* storage blocked */
		}
	};

	let threadId: string | null = null;
	if (consent === 'granted') {
		try {
			threadId = localStorage.getItem(storeKey());
		} catch {
			/* ignore */
		}
	}
	let status: 'open' | 'handoff' | 'closed' = 'open';
	let lastId = 0;
	let busy = false;
	let loaded = false;
	let poll: ReturnType<typeof setInterval> | null = null;
	const msgs: Msg[] = [];

	const api = async (path: string, init: RequestInit = {}) => {
		const c = cfg();
		const r = await fetch(`${c.apiBase}${path}`, {
			...init,
			credentials: 'omit',
			headers: { 'content-type': 'application/json', authorization: `Bearer ${c.apiKey}`, ...(init.headers || {}) },
		});
		if (!r.ok) throw new Error(`HTTP ${r.status}`);
		return r;
	};

	const scroll = () => (ms.scrollTop = ms.scrollHeight);
	const renderMsg = (m: Msg) => {
		const el = m.el || h('div');
		el.className = `m ${m.role}`;
		let html = m.role === 'agent' ? `<span class="who">${esc(t().agent)}</span>` : '';
		html += m.role === 'user' || m.role === 'system' ? `<p>${esc(m.content).replace(/\n/g, '<br>')}</p>` : md(m.content);
		if (m.citations?.length) {
			const used = m.citations.filter((c) => m.content.includes(`[${c.index}]`));
			const list = used.length ? used : [];
			if (list.length)
				html += `<div class="src">${esc(t().sources)}: ${list
					.map((c) => (c.source && /^https?:\/\//.test(c.source) ? `<a href="${esc(c.source)}" target="_blank" rel="noopener noreferrer">[${c.index}] ${esc(c.title)}</a>` : `[${c.index}] ${esc(c.title)}`))
					.join(' · ')}</div>`;
		}
		el.innerHTML = html;
		if (!m.el) {
			m.el = el;
			ms.append(el);
		}
		return el;
	};
	const add = (m: Msg) => {
		msgs.push(m);
		renderMsg(m);
		scroll();
		return m;
	};

	const renderChrome = () => {
		const c = cfg();
		const L = t();
		title.textContent = c.title;
		sub.textContent = status === 'handoff' ? L.human : L.online;
		logo.style.display = c.logo ? '' : 'none';
		if (c.logo && logo.getAttribute('src') !== c.logo) logo.src = c.logo;
		pn.setAttribute('aria-label', c.title);
		closeBtn.setAttribute('aria-label', L.close);
		newBtn.setAttribute('aria-label', L.newChat);
		newBtn.title = L.newChat;
		ta.placeholder = c.preview ? L.preview : L.placeholder;
		ta.disabled = c.preview;
		sd.setAttribute('aria-label', L.send);
		sd.disabled = busy || c.preview;
		hb.textContent = L.handoff;
		hb.style.display = c.handoff && status !== 'handoff' && !c.preview ? '' : 'none';
		if (consent === 'unknown' && c.requireConsent && !c.preview) {
			cs.style.display = '';
			cs.innerHTML = `${esc(L.consent)}<div><button class="bt" data-c="0">${esc(L.decline)}</button><button class="bt pr" data-c="1">${esc(L.accept)}</button></div>`;
		} else cs.style.display = 'none';
	};

	cs.addEventListener('click', (e) => {
		const b = (e.target as HTMLElement).closest('button');
		if (!b) return;
		setConsent(b.getAttribute('data-c') === '1');
	});
	function setConsent(granted: boolean) {
		consent = granted ? 'granted' : 'denied';
		try {
			if (granted) localStorage.setItem(consentKey(), '1');
			else {
				localStorage.removeItem(consentKey());
				localStorage.removeItem(storeKey());
			}
		} catch {
			/* ignore */
		}
		persist();
		renderChrome();
	}

	const startPolling = () => {
		if (poll || !threadId) return;
		poll = setInterval(fetchNew, 4000);
	};
	const stopPolling = () => {
		if (poll) clearInterval(poll);
		poll = null;
	};
	async function fetchNew() {
		if (!threadId) return;
		try {
			const r = await api(`/v1/threads/${encodeURIComponent(threadId)}/messages?after=${lastId}`, { method: 'GET' });
			const j = (await r.json()) as { status: typeof status; data: Msg[] };
			for (const m of j.data) {
				if (m.id) lastId = Math.max(lastId, m.id);
				if (m.role === 'agent' && !msgs.some((x) => x.id === m.id)) add({ id: m.id, role: 'agent', content: m.content });
			}
			if (j.status !== status) {
				status = j.status;
				renderChrome();
			}
			if (status !== 'handoff') stopPolling();
		} catch {
			/* keep polling */
		}
	}

	const restore = async () => {
		if (!threadId) return;
		try {
			const r = await api(`/v1/threads/${encodeURIComponent(threadId)}`, { method: 'GET' });
			const j = (await r.json()) as { status: typeof status; messages: (Msg & { id: number })[] };
			status = j.status;
			for (const m of j.messages) {
				lastId = Math.max(lastId, m.id);
				if (m.role !== 'system') add(m);
			}
			if (status === 'handoff') startPolling();
		} catch {
			threadId = null;
			persist();
		}
	};

	const ensureThread = async () => {
		if (threadId) return threadId;
		const r = await api('/v1/threads', { method: 'POST', body: JSON.stringify({ channel: 'web', metadata: { page: location.pathname } }) });
		threadId = ((await r.json()) as { id: string }).id;
		persist();
		return threadId;
	};

	async function send() {
		const text = ta.value.trim();
		if (!text || busy || cfg().preview) return;
		busy = true;
		ta.value = '';
		ta.style.height = '';
		renderChrome();
		add({ role: 'user', content: text });
		const bot: Msg = { role: 'assistant', content: '' };
		const typing = add({ role: 'assistant', content: '' });
		typing.el!.innerHTML = '<span class="dots"><i></i><i></i><i></i></span>';
		try {
			const id = await ensureThread();
			const r = await api('/v1/chat/completions', { method: 'POST', body: JSON.stringify({ messages: [{ role: 'user', content: text }], thread_id: id, stream: true }) });
			const reader = r.body!.pipeThrough(new TextDecoderStream()).getReader();
			let buf = '';
			let started = false;
			for (;;) {
				const rd = await reader.read();
				if (rd.done) break;
				buf += rd.value;
				let i: number;
				while ((i = buf.indexOf('\n\n')) >= 0) {
					const ev = buf.slice(0, i);
					buf = buf.slice(i + 2);
					for (const line of ev.split('\n')) {
						if (!line.startsWith('data:')) continue;
						const data = line.slice(5).trim();
						if (data === '[DONE]') continue;
						let j: any;
						try {
							j = JSON.parse(data);
						} catch {
							continue;
						}
						if (j.error) throw new Error(j.error.message);
						if (j.citations) bot.citations = j.citations;
						if (j.handoff && status !== 'handoff') {
							status = 'handoff';
							startPolling();
						}
						if (j.message_id) lastId = Math.max(lastId, j.message_id);
						const d = j.choices?.[0]?.delta?.content;
						if (d) {
							if (!started) {
								started = true;
								bot.el = typing.el;
								msgs.splice(msgs.indexOf(typing), 1, bot);
							}
							bot.content += d;
							renderMsg(bot);
							scroll();
						}
					}
				}
			}
			if (!started) {
				typing.el!.remove();
				msgs.splice(msgs.indexOf(typing), 1);
			} else renderMsg(bot);
		} catch {
			typing.el!.remove();
			msgs.splice(msgs.indexOf(typing), 1);
			add({ role: 'system', content: t().error });
		} finally {
			busy = false;
			renderChrome();
			ta.focus();
		}
	}

	async function handoff() {
		try {
			const id = await ensureThread();
			await api('/v1/handoff', { method: 'POST', body: JSON.stringify({ thread_id: id, reason: 'visitor requested a human' }) });
			status = 'handoff';
			add({ role: 'system', content: t().handoffDone });
			startPolling();
		} catch {
			add({ role: 'system', content: t().error });
		}
		renderChrome();
	}

	const newChat = () => {
		stopPolling();
		threadId = null;
		status = 'open';
		lastId = 0;
		persist();
		msgs.length = 0;
		ms.innerHTML = '';
		add({ role: 'assistant', content: cfg().welcome });
		renderChrome();
	};

	sd.addEventListener('click', send);
	hb.addEventListener('click', handoff);
	closeBtn.addEventListener('click', host.close);
	newBtn.addEventListener('click', newChat);
	ta.addEventListener('keydown', (e) => {
		if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
			e.preventDefault();
			send();
		}
		if (e.key === 'Escape') host.close();
	});
	ta.addEventListener('input', () => {
		ta.style.height = 'auto';
		ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`;
	});

	return {
		open() {
			if (!loaded) {
				loaded = true;
				add({ role: 'assistant', content: cfg().welcome });
				restore();
			}
			renderChrome();
			pn.classList.add('on');
			if (status === 'handoff') startPolling();
			setTimeout(() => ta.focus(), 50);
		},
		close() {
			pn.classList.remove('on');
			stopPolling();
		},
		update: renderChrome,
		setConsent,
	};
};

const mod: PanelModule = { mount };
window.__supportAgentPanel = mod;
