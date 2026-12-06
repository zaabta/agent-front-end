import { BadRequestException } from '@nestjs/common';
import { requireTrustedProviderEndpoint } from '../privacy/privacy-policies.js';

export type OllamaModelInfo = { name: string; capabilities: string[]; embeddingDimensions?: number };

export async function discoverOllamaModels(endpoint: string, probeEmbeddingDimensions = false): Promise<OllamaModelInfo[]> {
  const baseUrl = endpoint.replace(/\/+$/, '');
  requireTrustedProviderEndpoint('ollama', baseUrl);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/api/tags`, { redirect: 'error', signal: AbortSignal.timeout(8000) });
  } catch {
    return [];
  }
  if (!response.ok) return [];
  const tags = (await response.json()) as { models?: Array<{ name?: unknown }> };
  return (await Promise.all((tags.models ?? []).flatMap((model) => typeof model.name === 'string' ? [model.name] : []).map(async (name) => {
    try {
      const show = await fetch(`${baseUrl}/api/show`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: name }),
        signal: AbortSignal.timeout(8000),
      });
      const data = show.ok ? await show.json() as { capabilities?: unknown } : {};
      const capabilities = Array.isArray(data.capabilities) ? data.capabilities.filter((capability): capability is string => typeof capability === 'string') : [];
      let embeddingDimensions: number | undefined;
      if (probeEmbeddingDimensions && capabilities.includes('embedding')) {
        try {
          const embedding = await fetch(`${baseUrl}/api/embed`, {
            method: 'POST',
            redirect: 'error',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ model: name, input: ['dimension probe'] }),
            signal: AbortSignal.timeout(15000),
          });
          const output = embedding.ok ? await embedding.json() as { embeddings?: unknown } : {};
          const vector = Array.isArray(output.embeddings) ? output.embeddings[0] : undefined;
          if (Array.isArray(vector) && vector.length > 0 && vector.every((value) => typeof value === 'number' && Number.isFinite(value))) embeddingDimensions = vector.length;
        } catch {}
      }
      return { name, capabilities, ...(embeddingDimensions ? { embeddingDimensions } : {}) };
    } catch {
      return { name, capabilities: [] };
    }
  }))).filter((model) => model.capabilities.includes('completion') || model.capabilities.includes('vision') || model.capabilities.includes('embedding'));
}

export const ocrCompatible = (model: OllamaModelInfo) =>
  model.capabilities.includes('vision') && model.capabilities.includes('completion') && !model.capabilities.includes('embedding');

export async function assertOllamaModelCapabilities(endpoint: string, model: string, required: string[]) {
  const found = (await discoverOllamaModels(endpoint)).find((candidate) => candidate.name === model);
  if (!found || !required.every((capability) => found.capabilities.includes(capability)))
    throw new BadRequestException('OLLAMA_MODEL_UNAVAILABLE_OR_INCOMPATIBLE');
}

export async function installedOcrModels(endpoint: string): Promise<string[]> {
  return (await discoverOllamaModels(endpoint)).filter(ocrCompatible).map(({ name }) => name);
}

export async function assertInstalledOcrModel(endpoint: string, model: string): Promise<void> {
  if (!(await installedOcrModels(endpoint)).includes(model)) throw new BadRequestException('DOCUMENT_OCR_MODEL_UNAVAILABLE_OR_INCOMPATIBLE');
}
