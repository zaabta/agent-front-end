import assert from 'node:assert/strict';
import { test } from 'node:test';
import { qualityDocuments } from './fixtures/quality-documents.js';
import { parseDocument } from '../src/documents/parser.js';
import { DOCUMENT_EXTRACTION_DEFAULTS, parseOcrConfiguration } from '../src/documents/extraction-config.js';

test('six-format quality corpus parses the known project facts and structured cells', async () => {
  const facts = ['safety review', '120000', 'supplier delay', '2027-03-15', 'Pump', 'KKD'];
  const docs = await qualityDocuments();
  for (const [i, document] of docs.entries()) {
    const parsed = await parseDocument(document.filename, document.buffer, undefined, undefined, parseOcrConfiguration({
      ...DOCUMENT_EXTRACTION_DEFAULTS,
      DOCUMENT_PDF_NATIVE_MIN_CHARS: '1',
      DOCUMENT_PDF_NATIVE_MIN_COVERAGE: '0',
    }));
    assert.ok(parsed.text.includes(facts[i]!), document.filename);
    if (/xlsx|csv/.test(document.filename)) assert.ok(parsed.structuredCells?.length);
  }
});
