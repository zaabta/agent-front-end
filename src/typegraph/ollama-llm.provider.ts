import type { LLMGenerateOptions, LLMProvider } from '@typegraph-ai/sdk';
import { z } from 'zod';
import { currentUsageContext, persistUsage } from '../llm-admin/usage-recorder.js';
import type { PrismaService } from '../prisma/prisma.service.js';
import { resolveRuntimeRagModel } from '../llm-admin/runtime-model.js';
import { createLangGraphModel } from '../agent/graph/model-factory.js';

/** Uses the saved RAG provider and passes prompts through the active privacy gateway. */
export class OllamaTypegraphLlmProvider implements LLMProvider {
  private prisma?: PrismaService;
  setUsagePersistence(prisma: PrismaService) {
    this.prisma = prisma;
  }
  async generateText(prompt: string, systemPrompt?: string, options?: LLMGenerateOptions): Promise<string> {
    const result = await this.chat(prompt, systemPrompt, options, false);
    if (typeof result.message?.content !== 'string') throw new Error('OLLAMA_TYPEGRAPH_LLM_EMPTY_RESPONSE');
    return result.message.content;
  }

  async generateJSON<T = unknown>(
    prompt: string,
    systemPrompt?: string,
    options?: LLMGenerateOptions,
  ): Promise<T> {
    const result = await this.chat(prompt, systemPrompt, options, true);
    const text = result.message?.content;
    if (typeof text !== 'string') throw new Error('OLLAMA_TYPEGRAPH_LLM_EMPTY_RESPONSE');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new Error('OLLAMA_TYPEGRAPH_LLM_INVALID_JSON', { cause });
    }
    const schema = options?.schema as
      { safeParse?: (value: unknown) => { success: boolean; data?: T } } | undefined;
    if (schema?.safeParse) {
      const validated = schema.safeParse(parsed);
      if (!validated.success) throw new Error('OLLAMA_TYPEGRAPH_LLM_SCHEMA_MISMATCH');
      return validated.data as T;
    }
    return parsed as T;
  }

  private async chat(
    prompt: string,
    systemPrompt: string | undefined,
    options: LLMGenerateOptions | undefined,
    json: boolean,
  ) {
    const started = performance.now();
    const invocationId = crypto.randomUUID();
    let status: 'success' | 'failed' = 'success';
    let payload: { message?: { content?: string }; model?: string; prompt_eval_count?: number; eval_count?: number } | undefined;
    let failure: unknown;
    let selectedModel = '';
    const messages = [
      ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
      { role: 'user', content: prompt },
    ];
    const schema = options?.schema as z.ZodType | undefined;
    let runtime = currentUsageContext()?.runtime;
    try {
      if (!this.prisma) throw new Error('RAG_RUNTIME_SETTINGS_UNAVAILABLE');
      runtime ??= await resolveRuntimeRagModel(this.prisma);
      selectedModel = runtime.model;
      const model = createLangGraphModel({ ...runtime, maxOutputTokens: Math.min(options?.maxOutputTokens ?? 512, 512), temperature: 0 });
      const runnable = json && schema?.safeParse ? model.withStructuredOutput(schema, { method: 'jsonMode', includeRaw: true }) : model;
      const context = currentUsageContext();
      if (!context?.privacyInvoke && runtime.provider !== 'ollama') throw new Error('RAG_PRIVACY_CONTEXT_REQUIRED');
      const result: any = context?.privacyInvoke
        ? await context.privacyInvoke(runnable, messages, { signal: AbortSignal.timeout(120000) }, runtime)
        : await runnable.invoke(messages, { signal: AbortSignal.timeout(120000) });
      const raw = result?.raw ?? result;
      const content = typeof raw === 'string' ? raw : typeof raw?.content === 'string' ? raw.content : json ? JSON.stringify(result?.parsed ?? result) : undefined;
      if (typeof content !== 'string') throw new Error('OLLAMA_TYPEGRAPH_LLM_EMPTY_RESPONSE');
      payload = {
        model: raw?.response_metadata?.model_name,
        message: { content },
        prompt_eval_count: raw?.usage_metadata?.input_tokens,
        eval_count: raw?.usage_metadata?.output_tokens,
      };
      return payload;
    } catch (error) {
      status = 'failed';
      failure = error;
      throw error;
    } finally {
      const context = currentUsageContext();
      if (context && this.prisma) {
        const input = Number.isInteger(payload?.prompt_eval_count) ? payload!.prompt_eval_count! : null;
        const output = Number.isInteger(payload?.eval_count) ? payload!.eval_count! : null;
        await persistUsage(
          this.prisma,
          {
            ...context,
          runtime: runtime ?? { provider: 'ollama', model: selectedModel, ollamaThink: false },
          },
          {
            invocationId,
            usage:
              input === null && output === null
                ? undefined
                : {
                    inputTokens: input,
                    outputTokens: output,
                    totalTokens: input !== null && output !== null ? input + output : undefined,
                    modelId: payload?.model,
                  },
            status,
            latencyMs: performance.now() - started,
            source: 'ollama-api-chat',
            actualModel: payload?.model,
            error: failure,
          },
        );
      }
    }
  }
}

export const ollamaTypegraphLlm = new OllamaTypegraphLlmProvider();
