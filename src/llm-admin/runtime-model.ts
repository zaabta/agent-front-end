import type { PrismaService } from '../prisma/prisma.service.js';
import { effectiveCredential, type CloudProvider } from './provider-credentials.js';
import { LLM_ROLE } from './llm-admin.constants.js';
import { CLOUD_PROVIDERS, PROVIDER_DESCRIPTORS } from './provider-registry.js';
import { requireTrustedProviderEndpoint } from '../privacy/privacy-policies.js';
import type { LlmRole } from './llm-admin.types.js';
export type { LlmRole } from './llm-admin.types.js';

export interface RuntimeModelSnapshot { provider: string; model: string; ollamaUrl?: string; ollamaThink: boolean; apiKey?: string; requestTimeoutMs?: number; maxOutputTokens?: number; maxContextChars?: number; maxStreamDurationMs?: number; temperature?: number; capabilities?: Record<string, unknown>; role?: LlmRole | 'RAG' }
export interface RuntimeModelRolesSnapshot { router: RuntimeModelSnapshot; planner: RuntimeModelSnapshot; answer: RuntimeModelSnapshot }
export type RuntimeModelInput = RuntimeModelSnapshot | RuntimeModelRolesSnapshot;

export function modelEndpoint(provider: string, baseUrl?: string): string | undefined {
  if (provider === 'ollama') return baseUrl ? `${baseUrl.replace(/\/+$/, '')}/v1` : undefined;
  return Object.hasOwn(PROVIDER_DESCRIPTORS, provider) ? PROVIDER_DESCRIPTORS[provider as keyof typeof PROVIDER_DESCRIPTORS].endpoint() : undefined;
}
export function isRagModelCompatible(provider: string, capabilities: unknown) {
  const values = capabilities && typeof capabilities === 'object' ? capabilities as Record<string, unknown> : {};
  return provider === 'ollama' ? values.completion === true : values.embedding !== true;
}
function configuredOutputTokens(value?: string): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error('INVALID_RUNTIME_OUTPUT_TOKEN_LIMIT');
  return parsed;
}
export async function resolveRuntimeModel(prisma: PrismaService): Promise<RuntimeModelSnapshot> { return (await resolveRuntimeModels(prisma)).planner; }
export async function resolveRuntimeRagModel(prisma: PrismaService): Promise<RuntimeModelSnapshot> {
  const rows = await prisma.runtimeSetting.findMany({ where: { key: { in: ['RAG_PROVIDER', 'RAG_MODEL', 'OLLAMA_BASE_URL', 'OLLAMA_THINK', 'AGENT_REQUEST_TIMEOUT_MS'] } } });
  const values = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  const provider = values.RAG_PROVIDER || (values.RAG_MODEL ? 'ollama' : '');
  const model = values.RAG_MODEL ?? '';
  if (!provider || !model) throw new Error('RAG_MODEL_NOT_CONFIGURED');
  if (provider === 'ollama') requireTrustedProviderEndpoint('ollama', values.OLLAMA_BASE_URL ?? '');
  const registered = await prisma.registeredModel.findUnique({ where: { provider_modelId: { provider, modelId: model } } });
  if (!registered?.enabled || !registered.available || !isRagModelCompatible(provider, registered.capabilities)) throw new Error('ACTIVE_MODEL_UNAVAILABLE');
  const credential = CLOUD_PROVIDERS.includes(provider as CloudProvider)
    ? await effectiveCredential(prisma, provider as CloudProvider)
    : undefined;
  return {
    provider,
    model,
    ollamaUrl: provider === 'ollama' ? values.OLLAMA_BASE_URL : undefined,
    ollamaThink: values.OLLAMA_THINK === 'true',
    apiKey: credential?.key,
    requestTimeoutMs: Number(values.AGENT_REQUEST_TIMEOUT_MS ?? 180000),
    capabilities: registered.capabilities as Record<string, unknown>,
    role: 'RAG',
  };
}
export async function resolveRuntimeModels(prisma: PrismaService): Promise<RuntimeModelRolesSnapshot> {
  const rows = await prisma.runtimeSetting.findMany();
  const v = Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  const models = new Map<string, Promise<any>>(), credentials = new Map<string, Promise<{ key?: string }>>();
  const make = async (role: LlmRole): Promise<RuntimeModelSnapshot> => {
    const provider = v[`${role}_PROVIDER`] ?? v.AGENT_PROVIDER ?? '';
    const model = v[`${role}_MODEL`] ?? v.AGENT_MODEL ?? '';
    if (!provider || !model) throw new Error('AI_MODEL_NOT_CONFIGURED');
    const id = `${provider}:${model}`;
    const registered = await (models.get(id) ?? (() => { const p = prisma.registeredModel.findUnique({ where: { provider_modelId: { provider, modelId: model } } }); models.set(id, p); return p; })());
    if (!registered?.enabled || !registered.available || !registered.compatible) throw new Error('ACTIVE_MODEL_UNAVAILABLE');
    const maxOutputTokens = configuredOutputTokens(v[`${role}_MAX_OUTPUT_TOKENS`]);
    const max = Number((registered.capabilities as any)?.maxOutputTokens);
    if (maxOutputTokens && Number.isSafeInteger(max) && maxOutputTokens > max) throw new Error('OUTPUT_TOKEN_LIMIT_EXCEEDS_MODEL_MAXIMUM');
    let credential: { key?: string } | undefined;
    if (CLOUD_PROVIDERS.includes(provider as CloudProvider)) {
      const request = credentials.get(provider) ?? effectiveCredential(prisma, provider as CloudProvider);
      credentials.set(provider, request); credential = await request;
    }
    return { provider, model, ollamaUrl: provider === 'ollama' ? v.OLLAMA_BASE_URL : undefined, ollamaThink: v.OLLAMA_THINK === 'true', apiKey: credential?.key,
      requestTimeoutMs: Number(v.AGENT_REQUEST_TIMEOUT_MS ?? 180000), maxOutputTokens,
      capabilities: registered.capabilities as Record<string, unknown>,
      ...(role === LLM_ROLE.ANSWER ? { maxContextChars: Number(v.ANSWER_MAX_CONTEXT_CHARS ?? 12000), maxStreamDurationMs: Number(v.ANSWER_STREAM_MAX_DURATION_MS ?? 360000) } : {}), role };
  };
  const [router, planner, answer] = await Promise.all([make(LLM_ROLE.ROUTER), make(LLM_ROLE.PLANNER), make(LLM_ROLE.ANSWER)]);
  return { router, planner, answer };
}
export function modelForRole(runtime: RuntimeModelInput | undefined, role: LlmRole): RuntimeModelSnapshot {
  if (!runtime) throw new Error('AI_MODEL_NOT_CONFIGURED');
  if ('planner' in runtime) return ({ ROUTER: runtime.router, PLANNER: runtime.planner, ANSWER: runtime.answer } as const)[role];
  return { ...runtime, role };
}
export function modelRequestTimeoutMs(runtime: RuntimeModelSnapshot): number { return Math.max(1000, runtime.requestTimeoutMs ?? 180000); }
