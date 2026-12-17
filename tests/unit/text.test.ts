import { describe, expect, it } from 'vitest';
import { deflateSync } from 'node:zlib';
import { extractText, htmlToText, kindOf, pdfToText } from '../../src/kb/text';
import { buildReplyMime, encodeHeaderWord, isAutomated, replySubject, stripQuoted } from '../../src/mime';
import PostalMime from 'postal-mime';

function makePdf(content: string, compress = true): Uint8Array {
	const stream = compress ? deflateSync(Buffer.from(content, 'latin1')) : Buffer.from(content, 'latin1');
	const head = Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n4 0 obj\n<< /Length ${stream.length}${compress ? ' /Filter /FlateDecode' : ''} >>\nstream\n`, 'latin1');
	const tail = Buffer.from('\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1');
	return new Uint8Array(Buffer.concat([head, stream, tail]));
}

describe('text extraction', () => {
	it('converts HTML to readable text, dropping scripts and keeping structure', () => {
		const r = htmlToText('<html><head><title>Help &amp; FAQ</title><style>p{}</style></head><body><nav>x</nav><h1>Returns</h1><p>Within <b>30&nbsp;days</b>.</p><ul><li>Unused</li><li>Boxed</li></ul><script>alert(1)</script></body></html>');
		expect(r.title).toBe('Help & FAQ');
		expect(r.text).toContain('# Returns');
		expect(r.text).toContain('Within 30 days .');
		expect(r.text).toContain('- Unused');
		expect(r.text).not.toContain('alert');
	});
	it('extracts the text layer from FlateDecode and plain PDFs', async () => {
		const cs = 'BT /F1 12 Tf 72 712 Td (Warranty covers two years.) Tj T* [(Parts ) -300 (and labor)] TJ ET';
		expect(await pdfToText(makePdf(cs))).toMatch(/Warranty covers two years\.\s+Parts\s+and labor/);
		expect(await pdfToText(makePdf(cs, false))).toContain('Warranty covers two years.');
	});
	it('detects kinds and pulls Markdown titles', async () => {
		expect(kindOf('application/pdf')).toBe('pdf');
		expect(kindOf('', 'faq.md')).toBe('markdown');
		expect(kindOf('text/html; charset=utf-8')).toBe('html');
		expect((await extractText('markdown', '# Shipping\n\nWe ship worldwide.')).title).toBe('Shipping');
	});
});

describe('email MIME', () => {
	it('builds an RFC 5322 reply that parses back with threading headers and UTF-8', async () => {
		const raw = buildReplyMime({ from: 'support@acme.test', fromName: 'Acme 客服', to: 'jo@x.test', subject: '退貨問題', inReplyTo: '<orig@x.test>', references: '<root@x.test>', text: '您好！**30 天**內可退貨 [1]。', messageId: '<r1@acme.test>' });
		expect(raw).toContain('In-Reply-To: <orig@x.test>');
		expect(raw).toContain('References: <root@x.test> <orig@x.test>');
		expect(raw).toContain('Auto-Submitted: auto-replied');
		const p = await PostalMime.parse(raw);
		expect(p.subject).toBe('Re: 退貨問題');
		expect(p.from?.name).toBe('Acme 客服');
		expect(p.text?.trim()).toBe('您好！**30 天**內可退貨 [1]。');
		expect(p.html).toContain('<strong>30 天</strong>');
		expect(p.inReplyTo).toBe('<orig@x.test>');
	});
	it('does not stack Re: prefixes', () => {
		expect(replySubject('Re: hi')).toBe('Re: hi');
		expect(replySubject('hi')).toBe('Re: hi');
		expect(replySubject('')).toBe('Re: your message');
		expect(encodeHeaderWord('plain')).toBe('plain');
	});
	it('strips quoted history', () => {
		expect(stripQuoted('New question?\n\nOn Mon, Jan 1, 2026 at 10:00 Bob <b@x> wrote:\n> old stuff')).toBe('New question?');
		expect(stripQuoted('a\n> quoted\nb')).toBe('a\nb');
	});
	it('detects automated mail', () => {
		expect(isAutomated('mailer-daemon@x', new Headers())).toBe(true);
		expect(isAutomated('jo@x', new Headers({ 'auto-submitted': 'auto-replied' }))).toBe(true);
		expect(isAutomated('jo@x', new Headers({ precedence: 'bulk' }))).toBe(true);
		expect(isAutomated('jo@x', new Headers({ 'auto-submitted': 'no' }))).toBe(false);
	});
});
