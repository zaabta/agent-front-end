import { test } from 'node:test';
import assert from 'node:assert/strict';
import { missingRowBindings } from '../src/agent/semantic/answer-completeness.js';
const rows = [1, 2, 3].map(i => [1, 2].map(j => `ICNCELL_T1_${i}_${j}_END`));
test('all requested rows are present', () => assert.deepEqual(missingRowBindings(rows.map(r => r.join(' | ')).join('\n'), rows), []));
test('missing tied row is detected', () => assert.deepEqual(missingRowBindings(rows.slice(0, 2).map(r => r.join(' | ')).join('\n'), rows), [3]));
test('repeated row does not replace missing row', () => assert.deepEqual(missingRowBindings([rows[0], rows[0], rows[2]].map(r => r.join(' | ')).join('\n'), rows), [2]));
test('mixed fields across lines do not satisfy row', () => assert.deepEqual(missingRowBindings(rows[0].join('\n'), [rows[0]]), [1]));
