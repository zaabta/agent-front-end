import assert from 'node:assert/strict';
import { test } from 'node:test';
import { config } from '../src/config.js';
import { installedOcrModels, assertInstalledOcrModel } from '../src/documents/ocr-models.js';
import { DOCUMENT_EXTRACTION_DEFAULTS, parseOcrConfiguration } from '../src/documents/extraction-config.js';
import { extractImageText } from '../src/documents/ocr-extractor.js';
import { LlmAdminService } from '../src/llm-admin/llm-admin.service.js';

test('discovers OCR compatibility from installed Ollama capabilities, not model names', async (t) => {
  const approved = config.approvedLocalModelEndpoints;
  const endpoint = 'http://127.0.0.1:11434';
  config.approvedLocalModelEndpoints = [endpoint];
  t.after(() => { config.approvedLocalModelEndpoints = approved; });
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, init?: RequestInit) => {
    if (String(url).endsWith('/api/tags'))
      return Response.json({ models: [{ name: 'named-anything' }, { name: 'plain-language-model' }, { name: 'vector-encoder' }, { name: 'multimodal-embedding' }] });
    const model = JSON.parse(String(init?.body)).model as string;
    requests.push(model);
    const capabilities = model === 'named-anything' ? ['vision', 'completion'] : model === 'multimodal-embedding' ? ['vision', 'completion', 'embedding'] : model === 'vector-encoder' ? ['embedding'] : ['completion'];
    return Response.json({ capabilities });
  });

  assert.deepEqual(await installedOcrModels(endpoint), ['named-anything']);
  assert.deepEqual(requests.sort(), ['multimodal-embedding', 'named-anything', 'plain-language-model', 'vector-encoder']);
  await assertInstalledOcrModel(endpoint, 'named-anything');
  await assert.rejects(() => assertInstalledOcrModel(endpoint, 'plain-language-model'), /DOCUMENT_OCR_MODEL_UNAVAILABLE_OR_INCOMPATIBLE/);

  const prisma = {
    runtimeSetting: { findMany: async () => [{ key: 'OLLAMA_BASE_URL', value: endpoint }], findUnique: async () => null, upsert: async () => ({}) },
    runtimeSettingAudit: { create: async () => ({}) },
    $transaction: async (writes: Promise<unknown>[]) => Promise.all(writes),
  } as never;
  const service = new LlmAdminService(prisma);
  await service.updateSettings({ DOCUMENT_OCR_MODEL: 'named-anything' }, 'owner');
  await assert.rejects(
    () => service.updateSettings({ DOCUMENT_OCR_MODEL: 'plain-language-model' }, 'owner'),
    /DOCUMENT_OCR_MODEL_UNAVAILABLE_OR_INCOMPATIBLE/,
  );
});

test('rejects an OCR request before generation when the configured model loses vision capability', async (t) => {
  const approved = config.approvedLocalModelEndpoints;
  const endpoint = 'http://127.0.0.1:11434';
  config.approvedLocalModelEndpoints = [endpoint];
  t.after(() => { config.approvedLocalModelEndpoints = approved; });
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: URL) => {
    calls++;
    return String(url).endsWith('/api/tags')
      ? Response.json({ models: [{ name: 'glm-ocr:latest' }] })
      : Response.json({ capabilities: ['completion'] });
  });
  await assert.rejects(
    () => extractImageText(Buffer.from('image'), parseOcrConfiguration({
      ...DOCUMENT_EXTRACTION_DEFAULTS,
      OLLAMA_BASE_URL: endpoint,
      DOCUMENT_OCR_MODEL: 'glm-ocr:latest',
    })),
    /DOCUMENT_OCR_MODEL_UNAVAILABLE_OR_INCOMPATIBLE/,
  );
  assert.equal(calls, 2);
});

test('OCR defaults enforce output within context and use the configured generation options', async (t) => {
  const defaults = parseOcrConfiguration(DOCUMENT_EXTRACTION_DEFAULTS);
  assert.equal(defaults.timeoutMs, 120000);
  assert.equal(defaults.contextWindow, 8192);
  assert.equal(defaults.maxOutputTokens, 2048);
  assert.equal(defaults.temperature, 0);
  assert.throws(() => parseOcrConfiguration({
    ...DOCUMENT_EXTRACTION_DEFAULTS,
    DOCUMENT_OCR_CONTEXT_WINDOW: '1024',
    DOCUMENT_OCR_MAX_OUTPUT_TOKENS: '2048',
  }), /INVALID_DOCUMENT_OCR_CONTEXT_BUDGET/);
  assert.throws(() => parseOcrConfiguration({ ...DOCUMENT_EXTRACTION_DEFAULTS, DOCUMENT_OCR_TEMPERATURE: '2.1' }), /INVALID_DOCUMENT_OCR_SETTING/);
});

test('OCR settings are persisted through the existing runtime settings store', async () => {
  const saved = new Map<string, string>();
  const prisma: any = {
    runtimeSetting: {
      findMany: async () => [...saved].map(([key, value]) => ({ key, value })),
      findUnique: async ({ where }: any) => saved.has(where.key) ? { value: saved.get(where.key) } : null,
      upsert: async ({ where, create, update }: any) => {
        const value = saved.has(where.key) ? update.value : create.value;
        saved.set(where.key, value);
        return { key: where.key, value };
      },
    },
    runtimeSettingAudit: { create: async ({ data }: any) => data },
    providerCredential: { findUnique: async () => null },
    $transaction: async (writes: Promise<unknown>[]) => Promise.all(writes),
  };
  const service = new LlmAdminService(prisma);
  await service.updateSettings({
    DOCUMENT_OCR_TIMEOUT_MS: '120000',
    DOCUMENT_OCR_CONTEXT_WINDOW: '8192',
    DOCUMENT_OCR_MAX_OUTPUT_TOKENS: '2048',
    DOCUMENT_OCR_TEMPERATURE: '0',
  }, 'owner');
  assert.deepEqual(Object.fromEntries(saved), {
    DOCUMENT_OCR_TIMEOUT_MS: '120000',
    DOCUMENT_OCR_CONTEXT_WINDOW: '8192',
    DOCUMENT_OCR_MAX_OUTPUT_TOKENS: '2048',
    DOCUMENT_OCR_TEMPERATURE: '0',
  });
});

test('OCR request timeout aborts the configured Ollama request', async (t) => {
  const endpoint = 'http://127.0.0.1:11434';
  const approved = config.approvedLocalModelEndpoints;
  config.approvedLocalModelEndpoints = [endpoint];
  t.after(() => { config.approvedLocalModelEndpoints = approved; });
  t.mock.method(globalThis, 'fetch', async (url: URL, init?: RequestInit) => {
    if (String(url).endsWith('/api/tags')) return Response.json({ models: [{ name: 'glm-ocr:latest' }] });
    if (String(url).endsWith('/api/show')) return Response.json({ capabilities: ['completion', 'vision'] });
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  });
  const settings = parseOcrConfiguration({
    ...DOCUMENT_EXTRACTION_DEFAULTS,
    OLLAMA_BASE_URL: endpoint,
    DOCUMENT_OCR_MODEL: 'glm-ocr:latest',
  });
  await assert.rejects(
    () => extractImageText(Buffer.from('image'), { ...settings, timeoutMs: 10 }),
    /DOCUMENT_OCR_TIMEOUT/,
  );
});
