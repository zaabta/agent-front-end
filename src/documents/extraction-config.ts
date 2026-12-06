import { RUNTIME_SETTING_DEFAULTS } from '../llm-admin/runtime-settings.js';

export const DOCUMENT_EXTRACTION_DEFAULTS = Object.fromEntries(
  ['OLLAMA_BASE_URL', 'DOCUMENT_OCR_ENABLED', 'DOCUMENT_OCR_MODEL', 'DOCUMENT_OCR_TIMEOUT_MS', 'DOCUMENT_OCR_CONCURRENCY', 'DOCUMENT_OCR_CONTEXT_WINDOW', 'DOCUMENT_OCR_MAX_OUTPUT_TOKENS', 'DOCUMENT_OCR_TEMPERATURE', 'DOCUMENT_VISION_MODEL', 'DOCUMENT_PDF_RENDER_DPI', 'DOCUMENT_PDF_NATIVE_MIN_CHARS', 'DOCUMENT_PDF_NATIVE_MIN_COVERAGE', 'DOCUMENT_PDF_IMAGE_COVERAGE_THRESHOLD']
    .map((key) => [key, RUNTIME_SETTING_DEFAULTS[key]!]),
) as Record<string, string>;

export type DocumentExtractionSetting = keyof typeof DOCUMENT_EXTRACTION_DEFAULTS;
export type OcrConfiguration = {
  ollamaUrl: string;
  enabled: boolean;
  model: string;
  visionModel: string;
  timeoutMs: number;
  concurrency: number;
  contextWindow: number;
  maxOutputTokens: number;
  temperature: number;
  renderDpi: number;
  nativeMinChars: number;
  nativeMinCoverage: number;
  imageCoverageThreshold: number;
};

const bounds: Record<Exclude<DocumentExtractionSetting, 'OLLAMA_BASE_URL' | 'DOCUMENT_OCR_ENABLED' | 'DOCUMENT_OCR_MODEL' | 'DOCUMENT_VISION_MODEL'>, readonly [number, number]> = {
  DOCUMENT_OCR_TIMEOUT_MS: [1000, 600000],
  DOCUMENT_OCR_CONCURRENCY: [1, 4],
  DOCUMENT_OCR_MAX_OUTPUT_TOKENS: [128, 16000],
  DOCUMENT_OCR_CONTEXT_WINDOW: [1024, 131072],
  DOCUMENT_OCR_TEMPERATURE: [0, 2],
  DOCUMENT_PDF_RENDER_DPI: [72, 300],
  DOCUMENT_PDF_NATIVE_MIN_CHARS: [1, 2000],
  DOCUMENT_PDF_NATIVE_MIN_COVERAGE: [0, 1],
  DOCUMENT_PDF_IMAGE_COVERAGE_THRESHOLD: [0, 1],
};

export function parseOcrConfiguration(values: Record<string, string | undefined>): OcrConfiguration {
  const value = (key: DocumentExtractionSetting) => values[key] ?? DOCUMENT_EXTRACTION_DEFAULTS[key];
  const enabled = value('DOCUMENT_OCR_ENABLED');
  if (enabled !== 'true' && enabled !== 'false') throw new Error('INVALID_DOCUMENT_OCR_SETTING');
  const model = value('DOCUMENT_OCR_MODEL').trim();
  const visionModel = value('DOCUMENT_VISION_MODEL').trim();
  if (model.length > 250 || /\s/.test(model)) throw new Error('INVALID_DOCUMENT_OCR_MODEL');
  if (visionModel.length > 250 || /\s/.test(visionModel)) throw new Error('INVALID_DOCUMENT_VISION_MODEL');
  const number = (key: Exclude<DocumentExtractionSetting, 'OLLAMA_BASE_URL' | 'DOCUMENT_OCR_ENABLED' | 'DOCUMENT_OCR_MODEL' | 'DOCUMENT_VISION_MODEL'>) => {
    const parsed = Number(value(key));
    const [minimum, maximum] = bounds[key];
    if (!Number.isFinite(parsed) || parsed < minimum || parsed > maximum || (key !== 'DOCUMENT_PDF_NATIVE_MIN_COVERAGE' && key !== 'DOCUMENT_PDF_IMAGE_COVERAGE_THRESHOLD' && key !== 'DOCUMENT_OCR_TEMPERATURE' && !Number.isInteger(parsed)))
      throw new Error('INVALID_DOCUMENT_OCR_SETTING');
    return parsed;
  };
  const contextWindow = number('DOCUMENT_OCR_CONTEXT_WINDOW');
  const maxOutputTokens = number('DOCUMENT_OCR_MAX_OUTPUT_TOKENS');
  if (maxOutputTokens > contextWindow) throw new Error('INVALID_DOCUMENT_OCR_CONTEXT_BUDGET');
  return {
    ollamaUrl: value('OLLAMA_BASE_URL').trim(),
    enabled: enabled === 'true',
    model,
    visionModel,
    timeoutMs: number('DOCUMENT_OCR_TIMEOUT_MS'),
    concurrency: number('DOCUMENT_OCR_CONCURRENCY'),
    contextWindow,
    maxOutputTokens,
    temperature: number('DOCUMENT_OCR_TEMPERATURE'),
    renderDpi: number('DOCUMENT_PDF_RENDER_DPI'),
    nativeMinChars: number('DOCUMENT_PDF_NATIVE_MIN_CHARS'),
    nativeMinCoverage: number('DOCUMENT_PDF_NATIVE_MIN_COVERAGE'),
    imageCoverageThreshold: number('DOCUMENT_PDF_IMAGE_COVERAGE_THRESHOLD'),
  };
}
