import assert from 'node:assert/strict';
import test from 'node:test';
import { LlmAdminService } from '../src/llm-admin/llm-admin.service.js';

test('RAG model role saves configured cloud providers and returns the selected model', async (t) => {
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'test-rag-key';
  t.after(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
  });
  const values = new Map<string, string>([['RAG_MODEL', 'qwen3:8b']]);
  const audits: Array<{ key: string; newValue: string }> = [];
  const prisma: any = {
    runtimeSetting: {
      findMany: async () => [...values].map(([key, value]) => ({ key, value })),
      findUnique: async ({ where }: any) => values.has(where.key) ? { value: values.get(where.key) } : null,
      upsert: async ({ where, create, update }: any) => {
        const value = values.has(where.key) ? update.value : create.value;
        values.set(where.key, value);
        return { key: where.key, value };
      },
    },
    runtimeSettingAudit: {
      create: async ({ data }: any) => { audits.push(data); return data; },
    },
    registeredModel: {
      findUnique: async ({ where }: any) => ({
        enabled: true,
        available: true,
        compatible: false,
        capabilities: where.provider_modelId.provider === 'ollama'
          ? { completion: true, tools: false, embedding: false }
          : { embedding: false, tools: false },
        provider: where.provider_modelId.provider,
        modelId: where.provider_modelId.modelId,
      }),
    },
    providerCredential: { findUnique: async () => null },
    $transaction: async (operations: Promise<unknown>[]) => Promise.all(operations),
  };
  const service = new LlmAdminService(prisma);
  const local = await service.updateRoleConfiguration('rag', { provider: 'ollama', modelId: 'qwen3:8b' }, 'owner');
  assert.deepEqual(local.rag, { provider: 'ollama', modelId: 'qwen3:8b', source: 'role' });
  const result = await service.updateRoleConfiguration('rag', { provider: 'openai', modelId: 'gpt-4.1-mini' }, 'owner');
  assert.deepEqual(result.rag, { provider: 'openai', modelId: 'gpt-4.1-mini', source: 'role' });
  assert.equal(values.get('RAG_PROVIDER'), 'openai');
  assert.equal(values.get('RAG_MODEL'), 'gpt-4.1-mini');
  assert.deepEqual(audits.map(({ key }) => key).sort(), ['RAG_MODEL', 'RAG_MODEL', 'RAG_PROVIDER', 'RAG_PROVIDER']);
});
