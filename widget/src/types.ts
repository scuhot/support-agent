export type Theme = 'light' | 'dark';
export type Position = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';

export interface WidgetConfig {
	apiBase: string;
	apiKey: string;
	tenant: string;
	theme: 'light' | 'dark' | 'auto';
	position: Position;
	primary: string;
	logo: string;
	title: string;
	welcome: string;
	requireConsent: boolean;
	/** "granted" when the host page already collected consent, "none" to never store anything. */
	consent: '' | 'granted' | 'none';
	handoff: boolean;
	lang: 'en' | 'zh-TW';
	preview: boolean;
}

export interface PanelHost {
	root: ShadowRoot;
	config: () => WidgetConfig;
	theme: () => Theme;
	close: () => void;
}

export interface PanelController {
	open(): void;
	close(): void;
	update(): void;
	setConsent(granted: boolean): void;
}

export interface PanelModule {
	mount(host: PanelHost): PanelController;
}

declare global {
	interface Window {
		__supportAgentPanel?: PanelModule;
		SupportAgent?: {
			open(): void;
			close(): void;
			toggle(): void;
			setConsent(granted: boolean): void;
			setTheme(theme: 'light' | 'dark' | 'auto'): void;
		};
	}
}
