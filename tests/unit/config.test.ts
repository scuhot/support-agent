import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { applyConfig, buildConfigYaml, parseConfigYaml } from '../../src/config';
import { listModels, getTenant, findApiKey } from '../../src/db';
import { openSecret } from '../../src/crypto';
import { makeCtx } from './helpers';

const SPEC = `
tenant:
  id: acme-corp
  name: Acme Corp
  api_key: sa_sk_test_from_yaml
chat_models:
  - name: primary
    type: chat
    endpoint: https://llm.example.com/v1
    api_key: "\${LLM_KEY}"
    model: small-model
    format: openai-compatible
  - name: backup
    type: chat
    endpoint: https://other.example.com/generate
    api_key: plain-secret
    model: big-model
    format: custom
    schema:
      request_template: { prompt: "{{prompt}}" }
      response_path: output.text
embedding_models:
  - name: embed
    type: embedding
    endpoint: https://embed.example.com/v1
    api_key: "\${EMBED_KEY}"
    model: embed-small
    dimensions: 1536
    format: openai-compatible
knowledge_base:
  chunk_size: 1000
  chunk_overlap: 200
  similarity_threshold: 0.75
  max_context_documents: 5
widget:
  position: bottom-right
  primary_color: "#3b82f6"
  logo_url: https://acme.example/logo.png
  welcome_message: "Hi! How can I help you today?"
`;

describe('YAML config', () => {
	it('parses the spec schema', () => {
		const c = parseConfigYaml(SPEC);
		expect(c.tenant).toEqual({ id: 'acme-corp', name: 'Acme Corp', api_key: 'sa_sk_test_from_yaml' });
		expect(c.chat_models.map((m) => [m.name, m.priority, m.format])).toEqual([['primary', 0, 'openai-compatible'], ['backup', 1, 'custom']]);
		expect(c.embedding_models[0].dimensions).toBe(1536);
		expect(c.settings.knowledge_base).toMatchObject({ chunk_size: 1000, similarity_threshold: 0.75 });
	});
	it('lists every validation problem', () => {
		expect(() => parseConfigYaml('tenant: {id: "Bad Id"}\nchat_models:\n  - name: x\n    endpoint: ftp://x\n    format: weird')).toThrow(/tenant.id.*endpoint.*format/s);
		expect(() => parseConfigYaml(': : :')).toThrow(/Invalid YAML|mapping/);
		expect(() => parseConfigYaml('tenant: {id: ok-id}\nchat_models:\n  - {name: a, endpoint: "https://x", format: custom}')).toThrow(/request_template/);
	});
	it('imports, then exports with masked secrets and env refs kept, and re-imports idempotently', async () => {
		const c = makeCtx({ LLM_KEY: 'k1', EMBED_KEY: 'k2' });
		const r = await applyConfig(c.env, parseConfigYaml(SPEC));
		expect(r).toMatchObject({ tenant: 'acme-corp', created_tenant: true, api_key: 'created' });
		const models = await listModels(c.db, 'acme-corp');
		expect(models.length).toBe(3);
		const backup = models.find((m) => m.name === 'backup')!;
		expect(backup.api_key.startsWith('enc:v1:')).toBe(true);
		expect(await openSecret(c.env, backup.api_key)).toBe('plain-secret');
		expect(await findApiKey(c.db, 'sa_sk_test_from_yaml')).toBeTruthy();

		const t = (await getTenant(c.db, 'acme-corp'))!;
		expect(t.settings.widget.logo_url).toBe('https://acme.example/logo.png');
		const y = buildConfigYaml(t, models);
		const doc = parse(y);
		expect(doc.tenant.id).toBe('acme-corp');
		expect(doc.chat_models[0].api_key).toBe('${LLM_KEY}');
		expect(doc.chat_models[1].api_key).toBe('********');
		expect(doc.chat_models[1].schema.response_path).toBe('output.text');
		expect(y).not.toContain('plain-secret');

		const again = await applyConfig(c.env, parseConfigYaml(y));
		expect(again.models.every((m) => m.action === 'updated')).toBe(true);
		const after = (await listModels(c.db, 'acme-corp')).find((m) => m.name === 'backup')!;
		expect(await openSecret(c.env, after.api_key)).toBe('plain-secret'); // "********" kept the stored key
	});
});
