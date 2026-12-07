import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plannedToolSelections } from '../src/agent/tools/tool-registry.js';

test('planner execution deduplicates identical calls but preserves distinct arguments', () => {
  const selected = plannedToolSelections({ operation: 'sequence', steps: [
    { operation: 'registered_tool', toolId: 'mcp_0123456789abcdef0123456789abcdef', args: { q: 'one' } },
    { operation: 'retrieve', query: 'report' },
    { operation: 'registered_tool', toolId: 'mcp_0123456789abcdef0123456789abcdef', args: { q: 'one' } },
    { operation: 'retrieve', query: 'report' },
  ] }, 'question');
  assert.deepEqual(selected.map((item) => item.id), ['mcp_0123456789abcdef0123456789abcdef', 'document_search']);
  assert.deepEqual(selected[0]?.args, { q: 'one' });
  const distinct = plannedToolSelections({ operation: 'sequence', steps: [
    { operation: 'registered_tool', toolId: 'mcp_0123456789abcdef0123456789abcdef', args: { q: 'one' } },
    { operation: 'registered_tool', toolId: 'mcp_0123456789abcdef0123456789abcdef', args: { q: 'two' } },
  ] }, 'question');
  assert.equal(distinct.length, 2);
});
