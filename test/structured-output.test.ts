import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { invokeStructuredOutput } from '../src/agent/graph/structured-output.js';

const runtime = { provider: 'ollama', model: 'private-model-id' } as any;

test('retries one schema validation error on the same configured model and hides output values', async () => {
  const messages: unknown[][] = [];
  const logs: string[] = [];
  const original = console.error;
  console.error = (message?: unknown) => logs.push(String(message));
  try {
    const result = await invokeStructuredOutput({
      node: 'planner', schemaName: 'planSchema', schema: z.object({ route: z.string() }).strict(),
      runtime, requestId: 'request-safe', messages: ['masked prompt'],
      invoke: async (input) => {
        messages.push(input);
        return messages.length === 1
          ? { parsed: { route: 'workspace', secret: 'must-not-be-logged' } }
          : { parsed: { route: 'workspace' } };
      },
    });
    assert.deepEqual(result.parsed, { route: 'workspace' });
    assert.equal(result.attempts, 2);
    assert.equal(messages.length, 2);
    assert.match(String((messages[1]!.at(-1) as any).content), /unrecognized_keys/);
    assert.doesNotMatch(logs.join(' '), /must-not-be-logged|masked prompt/);
    const event = JSON.parse(logs[0]!);
    assert.equal(event.node, 'planner');
    assert.equal(event.expectedSchema, 'planSchema');
    assert.deepEqual(event.validationIssues, [{ path: '', code: 'unrecognized_keys' }]);
  } finally {
    console.error = original;
  }
});

test('does not retry a non-validation provider failure', async () => {
  let calls = 0;
  await assert.rejects(invokeStructuredOutput({
    node: 'router', schemaName: 'routeSchema', schema: z.object({ route: z.string() }),
    runtime, requestId: 'request-safe', messages: [],
    invoke: async () => { calls++; throw new Error('provider unavailable'); },
  }));
  assert.equal(calls, 1);
});

test('schema recovery includes the schema-owned alternatives for invalid enum values', async () => {
  const messages: unknown[][] = [];
  const result = await invokeStructuredOutput({
    node: 'planner', schemaName: 'planSchema',
    schema: z.object({ operation: z.enum(['respond', 'registered_tool', 'sequence']) }),
    runtime, requestId: 'request-enum', messages: [],
    invoke: async (input) => {
      messages.push(input);
      return { parsed: messages.length === 1 ? { operation: 'unknown_legacy_tool' } : { operation: 'registered_tool' } };
    },
  });
  assert.equal(result.parsed.operation, 'registered_tool');
  assert.match(String((messages[1]!.at(-1) as any).content), /expectedValues.*respond.*registered_tool.*sequence/);
});
