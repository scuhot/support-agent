#!/usr/bin/env node
// Builds the widget into public/widget/ and enforces the size budget: loader + panel < 50 KB gzipped.
import { build } from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

const BUDGET = 50 * 1024;
mkdirSync('public/widget', { recursive: true });
const common = { bundle: true, minify: true, format: 'iife', target: ['es2020', 'chrome90', 'firefox90', 'safari14'], legalComments: 'none', logLevel: 'warning' };
await build({ ...common, entryPoints: ['widget/src/loader.ts'], outfile: 'public/widget/v1.js' });
await build({ ...common, entryPoints: ['widget/src/panel.ts'], outfile: 'public/widget/v1-panel.js' });

const report = {};
let total = 0;
for (const f of ['v1.js', 'v1-panel.js']) {
	const buf = readFileSync(`public/widget/${f}`);
	const gz = gzipSync(buf, { level: 9 }).length;
	total += gz;
	report[f] = { bytes: buf.length, gzip: gz };
}
report.total_gzip = total;
report.budget_gzip = BUDGET;
writeFileSync('public/widget/size.json', JSON.stringify(report, null, 2) + '\n');
console.log(`widget: v1.js ${report['v1.js'].bytes} B (${report['v1.js'].gzip} B gz), v1-panel.js ${report['v1-panel.js'].bytes} B (${report['v1-panel.js'].gzip} B gz), total ${total} B gzipped / budget ${BUDGET} B`);
if (total > BUDGET) {
	console.error('widget exceeds the 50 KB gzip budget');
	process.exit(1);
}
