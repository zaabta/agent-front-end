import assert from 'node:assert/strict';
import test from 'node:test';
import { HumanMessage } from '@langchain/core/messages';
import { createPrivacyGateway } from '../src/privacy/privacy-gateway.js';
import { EMPTY_PRIVACY_POLICY_CONFIG } from '../src/privacy/privacy-policies.js';
import type { RuntimeModelSnapshot } from '../src/llm-admin/runtime-model.js';

// No provider credentials, database, network or production data are used.
const runtime = { provider: 'openai' } as RuntimeModelSnapshot;
const fields = ['baseline_total_hours', 'comparison_total_hours', 'change_hours', 'change_percent'];
const values = ['381927.125', '385627.125', '3700.000123', '0.968771234'];
const schema = { type: 'object', properties: { rows: { type: 'array', items: {
  type: 'object', properties: Object.fromEntries(fields.map(name => [name, {
    type: 'number', 'x-sitepilot-security': 'AGGREGATE',
  }])) } } } };
const fixture = () => ({ rows: [Object.fromEntries(fields.map((name, i) => [name, values[i]]))] });
const context = { source: 'registered-tool', classification: 'INTERNAL' };

for (const cached of [false, true]) {
  test(`real gateway preserves field bindings (${cached ? 'cached fixture' : 'fresh fixture'})`, async () => {
    const privacy = createPrivacyGateway({ ...EMPTY_PRIVACY_POLICY_CONFIG, rules: [{
      id: 'metadata-approval', enabled: true, action: 'ALLOW', source: 'schema-metadata',
      classification: 'INTERNAL', tenantId: 'test-tenant', providerTrust: 'EXTERNAL',
    }] }, 'test-tenant');
    privacy.setDestination(runtime);
    const raw = cached ? JSON.parse(JSON.stringify(fixture())) : fixture();
    const protectedData = JSON.parse(privacy.protectEvidence(raw, schema, context));
    assert.deepEqual(Object.keys(protectedData.rows[0]), fields, 'stage 1 changed field names');
    const bindings = new Map<string, string>();
    const row = Object.fromEntries(fields.map((field, i) => {
      const token = protectedData.rows[0][field];
      assert.notEqual(token, values[i], 'stage 1 exposed aggregate');
      const id = `ICNCELL_T1_1_${i + 1}_END`;
      bindings.set(id, token);
      return [field, id];
    }));
    privacy.allowValues([...bindings.keys()]);
    const response = await privacy.invoke({ async invoke(input: unknown) {
      const wire = JSON.stringify(input);
      for (const value of values) assert.ok(!wire.includes(value), 'stage 2 exposed aggregate');
      for (const [field, id] of Object.entries(row)) {
        assert.ok(wire.includes(JSON.stringify(`${field}` ).slice(1, -1)), `stage 2 lost field ${field}`);
        assert.ok(wire.includes(id), `stage 2 lost binding for ${field}`);
      }
      // Inspect actual message content, not merely independent token presence.
      const message = (input as HumanMessage[])[0];
      assert.equal(typeof message.content, 'string');
      assert.deepEqual(JSON.parse(message.content as string).rows[0], row, 'stage 2 changed field-to-cell mapping');
      return 'ICNCELL_T1_1_3_END';
    } }, [new HumanMessage(JSON.stringify({ rows: [row] }))], {}, 'answer', runtime);
    assert.equal(privacy.restoreForAnswer(bindings.get(response) ?? response), values[2]);
  });
}

for (const action of ['REDACT', 'BLOCK'] as const) {
  test(`real gateway honors ${action} field policy`, () => {
    const privacy = createPrivacyGateway({ ...EMPTY_PRIVACY_POLICY_CONFIG, rules: [{
      id: 'test-rule', enabled: true, action, classification: 'AGGREGATE',
      source: 'registered-tool', fieldPath: 'rows[0].change_hours',
    }] }, 'test-tenant');
    privacy.setDestination(runtime);
    const protect = () => privacy.protectEvidence(fixture(), schema, context);
    if (action === 'BLOCK') assert.throws(protect);
    else assert.equal(JSON.parse(protect()).rows[0].change_hours, '[REDACTED]');
  });
}
