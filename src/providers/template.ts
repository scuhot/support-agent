// JSON-path extraction and {{placeholder}} templates for the "custom" request/response schema mode.

type Tok = { k: 'key'; v: string } | { k: 'idx'; v: number } | { k: 'all' };

/** Parses "$.a.b[0]['x-y'][*].c" / "a.b[0].c" / "choices.0.text" into tokens. */
export function parsePath(path: string): Tok[] {
	const s = path.trim().replace(/^\$\.?/, '');
	const out: Tok[] = [];
	let i = 0;
	while (i < s.length) {
		const ch = s[i];
		if (ch === '.') {
			i++;
			continue;
		}
		if (ch === '[') {
			const end = s.indexOf(']', i);
			if (end < 0) throw new Error(`bad JSON path: ${path}`);
			const inner = s.slice(i + 1, end).trim();
			if (inner === '*') out.push({ k: 'all' });
			else if (/^-?\d+$/.test(inner)) out.push({ k: 'idx', v: Number(inner) });
			else out.push({ k: 'key', v: inner.replace(/^['"]|['"]$/g, '') });
			i = end + 1;
			continue;
		}
		let j = i;
		while (j < s.length && s[j] !== '.' && s[j] !== '[') j++;
		const name = s.slice(i, j);
		if (name === '*') out.push({ k: 'all' });
		else if (/^\d+$/.test(name)) out.push({ k: 'idx', v: Number(name) });
		else out.push({ k: 'key', v: name });
		i = j;
	}
	return out;
}

/** Evaluates a path. With a [*] wildcard the result is an array (mapped over every element). */
export function getPath(obj: unknown, path: string): unknown {
	const toks = parsePath(path);
	const walk = (cur: unknown, t: number): unknown => {
		if (t >= toks.length) return cur;
		if (cur === null || cur === undefined) return undefined;
		const tok = toks[t];
		if (tok.k === 'all') {
			const arr = Array.isArray(cur) ? cur : typeof cur === 'object' ? Object.values(cur as object) : [];
			return arr.map((x) => walk(x, t + 1));
		}
		if (tok.k === 'idx') {
			if (!Array.isArray(cur)) return undefined;
			return walk(cur[tok.v < 0 ? cur.length + tok.v : tok.v], t + 1);
		}
		if (typeof cur !== 'object') return undefined;
		return walk((cur as Record<string, unknown>)[tok.v], t + 1);
	};
	return walk(obj, 0);
}

const PH = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/g;
const WHOLE = /^\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}$/;

/** Interpolates placeholders inside a string. Non-string values are JSON-encoded. Unknown placeholders become ''. */
export function renderString(s: string, vars: Record<string, unknown>): string {
	return s.replace(PH, (_, name: string) => {
		const v = vars[name];
		if (v === undefined || v === null) return '';
		return typeof v === 'string' ? v : JSON.stringify(v);
	});
}

/**
 * Renders a JSON template. A string that is exactly "{{name}}" becomes the raw value (keeps arrays/numbers/booleans),
 * otherwise placeholders are interpolated as text. Keys may contain placeholders too.
 */
export function renderTemplate(tpl: unknown, vars: Record<string, unknown>): unknown {
	if (typeof tpl === 'string') {
		const m = tpl.match(WHOLE);
		if (m) return vars[m[1]] === undefined ? null : vars[m[1]];
		return renderString(tpl, vars);
	}
	if (Array.isArray(tpl)) return tpl.map((x) => renderTemplate(x, vars));
	if (tpl && typeof tpl === 'object') {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(tpl)) out[renderString(k, vars)] = renderTemplate(v, vars);
		return out;
	}
	return tpl;
}
