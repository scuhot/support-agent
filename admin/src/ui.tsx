import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { DICTS, type Dict, type Lang } from './i18n';
import type { Tenant } from './api';

export interface AppCtx {
	t: Dict;
	lang: Lang;
	tenant: Tenant | null;
	tenants: Tenant[];
	reloadTenants: () => Promise<void>;
	setTenantId: (id: string) => void;
	toast: (msg: string, kind?: 'ok' | 'err') => void;
}
export const Ctx = createContext<AppCtx>(null as unknown as AppCtx);
export const useApp = () => useContext(Ctx);
export const dictFor = (l: Lang) => DICTS[l];

export function Card({ title, actions, children, className = '' }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
	return (
		<section className={`card ${className}`}>
			{(title || actions) && (
				<header className="card-h">
					<h3>{title}</h3>
					<div className="row gap">{actions}</div>
				</header>
			)}
			<div className="card-b">{children}</div>
		</section>
	);
}

export function Field({ label, hint, children }: { label: ReactNode; hint?: ReactNode; children: ReactNode }) {
	return (
		<label className="field">
			<span className="lbl">{label}</span>
			{children}
			{hint && <span className="hint">{hint}</span>}
		</label>
	);
}

export function Modal({ title, onClose, children, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; wide?: boolean }) {
	useEffect(() => {
		const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
		window.addEventListener('keydown', k);
		return () => window.removeEventListener('keydown', k);
	}, [onClose]);
	return (
		<div className="modal-bg" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
			<div className={`modal ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true">
				<header className="card-h">
					<h3>{title}</h3>
					<button className="btn ghost" onClick={onClose} aria-label="close">
						✕
					</button>
				</header>
				<div className="card-b">{children}</div>
			</div>
		</div>
	);
}

export function Badge({ kind = 'muted', children }: { kind?: string; children: ReactNode }) {
	return <span className={`badge ${kind}`}>{children}</span>;
}

export function sentimentKind(s: number | null | undefined) {
	if (s === null || s === undefined) return 'muted';
	return s >= 0.2 ? 'ok' : s <= -0.2 ? 'err' : 'warn';
}

export const fmtTime = (ms: number | null | undefined, lang: Lang) => (ms ? new Date(ms).toLocaleString(lang === 'zh-TW' ? 'zh-TW' : 'en-US', { dateStyle: 'short', timeStyle: 'short' }) : '—');

/** Loads data with a reload function; errors go to the toast. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[]): [T | null, () => Promise<void>, boolean] {
	const { toast } = useApp();
	const [data, setData] = useState<T | null>(null);
	const [loading, setLoading] = useState(true);
	const load = useCallback(async () => {
		setLoading(true);
		try {
			setData(await fn());
		} catch (e) {
			toast((e as Error).message, 'err');
		} finally {
			setLoading(false);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, deps);
	useEffect(() => {
		load();
	}, [load]);
	return [data, load, loading];
}

export function CopyBtn({ text }: { text: string }) {
	const { t } = useApp();
	const [done, setDone] = useState(false);
	return (
		<button
			className="btn sm"
			onClick={async () => {
				await navigator.clipboard?.writeText(text).catch(() => {});
				setDone(true);
				setTimeout(() => setDone(false), 1200);
			}}
		>
			{done ? t.copied : t.copy}
		</button>
	);
}
