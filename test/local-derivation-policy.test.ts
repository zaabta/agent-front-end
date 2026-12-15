import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPrivacyGateway } from '../src/privacy/privacy-gateway.js';
import { EMPTY_PRIVACY_POLICY_CONFIG } from '../src/privacy/privacy-policies.js';
import type { PrivacyPolicyRule } from '../src/privacy/privacy.types.js';

const approval = { id: 'local-aggregate', enabled: true, action: 'ALLOW', tenantId: 'tenant-a', source: 'registered-tool', classification: 'AGGREGATE', providerTrust: 'LOCAL' } as PrivacyPolicyRule;
const fields = Array.from({ length: 40 }, (_, i) => `rows[${i}].total_hours`);
const path = 'derived.avg.total_hours';
const gateway = (rules: PrivacyPolicyRule[], tenant = 'tenant-a') => createPrivacyGateway({ ...EMPTY_PRIVACY_POLICY_CONFIG, rules }, tenant);

test('one explicit tenant approval supports dynamic aggregate rows with opaque output', () => {
  const privacy = gateway([approval]);
  assert.equal(privacy.authorizeLocalDerivation(fields, path), true);
  const token = privacy.protectDerivedMeasure(9419.6875, fields, path);
  assert.match(token ?? '', /^⟦VALUE:NUMBER:/);
  assert.equal(privacy.restoreForAnswer(token), '9419.6875');
});
test('default local policy permits derivation without extra approval', () => {
  assert.equal(gateway([]).authorizeLocalDerivation(fields, path), true);
  assert.equal(gateway([approval], 'tenant-b').authorizeLocalDerivation(fields, path), true);
});
test('specific restrictions override broad local approval', () => {
  for (const action of ['BLOCK', 'REDACT'] as const) {
    for (const fieldPath of [fields[17], path, 'rows']) {
      const restriction = { ...approval, id: 'restriction', action, fieldPath };
      const expected = fieldPath === path ? 'local_policy_output_denied' : 'local_policy_field_denied';
      assert.equal(gateway([approval, restriction]).authorizeLocalDerivation(fields, path), expected);
      assert.equal(gateway([approval, restriction]).protectDerivedMeasure(10, fields, path), undefined);
      assert.equal(gateway([approval, { ...restriction, providerTrust: 'EXTERNAL' }]).authorizeLocalDerivation(fields, path), expected);
    }
  }
});
test('invalid paths are rejected and unrelated terms do not block computation', () => {
  assert.equal(gateway([approval]).authorizeLocalDerivation(fields.slice(1), path), 'local_policy_invalid_path');
  const rule = { ...approval, id: 'term', action: 'BLOCK' as const, terms: ['restricted'] };
  assert.equal(gateway([rule]).authorizeLocalDerivation(fields, path, fields.map(() => 100)), true);
});

test('matching operand and output terms deny derivation', () => {
  const f = ['rows[0].total_hours'];
  const rule = { ...approval, id: 'term', action: 'BLOCK' as const, terms: ['12345'] };
  assert.equal(gateway([rule]).authorizeLocalDerivation(f, path, [12345]), 'local_policy_term_match');
  assert.equal(gateway([rule]).protectDerivedMeasure(12345, f, path, [100]), undefined);
  const privacy = createPrivacyGateway({ ...EMPTY_PRIVACY_POLICY_CONFIG, sensitiveTerms: ['12345'] });
  assert.equal(privacy.authorizeLocalDerivation(f, path, [100]), true);
  assert.equal(privacy.authorizeLocalDerivation(f, path, [12345]), 'local_policy_term_match');
  assert.equal(privacy.protectDerivedMeasure(12345, f, path, [100]), undefined);
});

test('foreign tenant restriction does not change current tenant policy', () => {
  const restriction = { ...approval, action: 'BLOCK' as const };
  assert.equal(gateway([restriction], 'tenant-b').authorizeLocalDerivation(fields, path), true);
  assert.equal(gateway([restriction]).authorizeLocalDerivation(fields, path), 'local_policy_field_denied');
});

test('global approval works without tenant and independently of masking', () => {
  const globalApproval = { ...approval, tenantId: undefined };
  for (const maskingEnabled of [true, false]) {
    const privacy = createPrivacyGateway({ ...EMPTY_PRIVACY_POLICY_CONFIG, maskingEnabled, rules: [globalApproval] });
    assert.equal(privacy.authorizeLocalDerivation(fields, path), true);
    assert.match(privacy.protectDerivedMeasure(10, fields, path) ?? '', /^⟦VALUE:NUMBER:/);
  }
});

test('count paths protect output and respect internal operand restrictions', () => {
  const f = ['rows[0].label','rows[1].label'];
  for (const kind of ['count','distinct_count']) {
    const p = `derived.${kind}.label`;
    const privacy = gateway([]);
    assert.equal(privacy.authorizeLocalDerivation(f,p,['A','B']),true);
    assert.equal(privacy.restoreForAnswer(privacy.protectDerivedMeasure(2,f,p,['A','B'])),'2');
    assert.equal(privacy.authorizeLocalDerivation(f,p),'local_policy_invalid_path');
    const restriction = {...approval,classification:'INTERNAL' as const,action:'BLOCK' as const,fieldPath:f[0]};
    assert.equal(gateway([restriction]).authorizeLocalDerivation(f,p,['A','B']),'local_policy_field_denied');
  }
});
