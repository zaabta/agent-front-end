import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BackendTools, retryTransientCustomGet } from '../src/agent/tools/backend-tools.js';
import { SemanticAnalyticsService, validateSemanticDatabaseTarget } from '../src/agent/semantic/semantic-analytics.service.js';
import { CustomToolError } from '../src/agent/tools/custom-http-tool.js';
import { builtinToolSchemas, createAgentToolRegistry } from '../src/agent/tools/tool-registry.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { decryptCredential, encryptCredential } from '../src/llm-admin/provider-credentials.js';

const toolId = 'f9237c78-64ae-40df-91c7-21e0915d2f15';
const dbTool = () => ({
  id: toolId,
  name: 'customer_search',
  displayName: 'Search customers',
  description: 'Search authorized CRM customers.',
  connectionProfile: 'crm',
  path: '/customers',
  queryMappings: { q: 'query' },
  inputSchema: {
    type: 'object',
    properties: { query: { type: 'string', maxLength: 100 } },
    required: ['query'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: { id: { type: 'string' } },
    required: ['id'],
    additionalProperties: false,
  },
  authHeaderName: null,
  authPrefix: null,
  authSecretId: 'secret-ref',
  authSecret: null,
  enabled: true,
  archivedAt: null,
  configurationVersion: 4,
  timeoutMs: 1000,
  maxResponseBytes: 4096,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  createdBy: 'owner',
  updatedBy: 'owner',
});
const principal = { userId: 'user-1', tenantId: 'tenant-1', authMethod: 'jwt' as const };
const crmProfile = {
  tenantId: principal.tenantId,
  id: 'crm',
  displayName: 'CRM',
  baseUrl: 'https://api.example.com/v1',
  authStrategy: 'NONE',
  enabled: true,
};
const profileModel = {
  findMany: async ({ where }: any) => (where.tenantId === principal.tenantId ? [crmProfile] : []),
  findUnique: async ({ where }: any) =>
    where.tenantId_id.tenantId === crmProfile.tenantId && where.tenantId_id.id === crmProfile.id
      ? crmProfile
      : null,
};

test('custom tool execution history receives the owning conversation and turn identifiers', async () => {
  let received: any;
  const backendTools = {
    catalog: async () => [{
      id: `custom_${toolId.replaceAll('-', '')}`,
      name: 'customer_search',
      description: 'Search customers',
      input: { type: 'object', properties: {}, additionalProperties: true },
      version: 4,
    }],
    execute: async (...args: any[]) => { received = args; return { ok: true }; },
  };
  const registry = createAgentToolRegistry({
    typegraph: {} as any,
    backendTools: backendTools as any,
    executionContext: { conversationId: 'conversation-1', logicalRequestId: 'turn-1' },
  });
  const catalog = await registry.catalog(principal);
  const result = await registry.execute(
    { id: `custom_${toolId.replaceAll('-', '')}`, args: {} },
    {
      principal,
      signal: AbortSignal.timeout(1000),
      requestId: 'graph-request-id',
      maxContextChars: 1000,
      catalog,
      backendTools: backendTools as any,
      restore: (value) => value,
    },
  );
  assert.equal(result.status, 'executed');
  assert.equal((result as any).result.execution.status, 'completed');
  assert.equal((result as any).result.execution.evidence.completeness, 'not_assessed');
  assert.equal((result as any).result.execution.evidence.intentSatisfied, false);
  assert.deepEqual(received[4], {
    snapshotVersion: 4,
    conversationId: 'conversation-1',
    logicalRequestId: 'turn-1',
  });
});

test('custom JSON Schema rejects missing required arguments before HTTP execution', async () => {
  let executionCount = 0;
  const toolName = `custom_${toolId.replaceAll('-', '')}`;
  const backendTools = {
    catalog: async () => [{
      id: toolName,
      description: 'Retrieve monthly overtime totals',
      input: {
        type: 'object',
        properties: { year: { type: 'integer' }, month: { type: 'integer', minimum: 1, maximum: 12 } },
        required: ['year', 'month'],
        additionalProperties: false,
      },
      version: 4,
    }],
    execute: async () => { executionCount++; return {}; },
  };
  const registry = createAgentToolRegistry({ typegraph: {} as any, backendTools: backendTools as any });
  const catalog = await registry.catalog(principal);
  const result = await registry.execute(
    { id: toolName, args: {} },
    {
      principal,
      signal: AbortSignal.timeout(1000),
      requestId: 'request-a',
      maxContextChars: 1000,
      catalog,
      backendTools: backendTools as any,
      restore: (value) => value,
    },
  );
  assert.deepEqual(result, {
    status: 'invalid', missingFields: ['year', 'month'], validationIssues: [
      { path: 'year', code: 'invalid_type', reason: 'Invalid input: expected number, received undefined' },
      { path: 'month', code: 'invalid_type', reason: 'Invalid input: expected number, received undefined' },
    ],
  });
  assert.equal(executionCount, 0);
});

test('isolated semantic capability exposes only the generic semantic tools', async () => {
  const semanticAnalytics = {
    discover: async () => ({ domains: [{ name: 'DailyReports', measures: [{ name: 'DailyReports.adamGun', type: 'sum', title: 'Adam-gün', meta: { unit: 'person-days' } }], dimensions: [], segments: [] }] }),
    query: async (query: any) => ({ query, annotation: { measures: { 'DailyReports.adamGun': { type: 'number', title: 'Adam-gün' } } }, data: [{ 'DailyReports.adamGun': '2' }], execution: { status: 'completed' }, classification: 'AGGREGATE' }),
    explain: async () => ({ status: 'unsupported' }),
  };
  const registry = createAgentToolRegistry({
    typegraph: {} as any,
    semanticAnalytics: semanticAnalytics as any,
    capabilities: { semanticAnalytics: true, rag: false, mcp: false, customTools: false },
  });
  const catalog = await registry.catalog(principal);
  assert.deepEqual(catalog.map(({ id }) => id), ['semantic_discover', 'semantic_query', 'semantic_explain']);
  assert.ok(catalog.every(({ version, source }) => version === 1 && source === 'semantic'));
  const result = await registry.execute(
    { id: 'semantic_query', args: { query: { measures: ['DailyReports.adamGun'] } } },
    {
      principal,
      signal: AbortSignal.timeout(1000),
      requestId: 'semantic-eval-test',
      maxContextChars: 1000,
      catalog,
      audit: async () => undefined,
      restore: (value) => value,
    },
  );
  assert.equal(result.status, 'executed');
  assert.equal((result.result as any).classification, 'AGGREGATE');
  await assert.rejects(registry.execute(
    { id: 'semantic_query', args: { query: { measures: ['DailyReports.adamGun'] } } },
    {
      principal,
      signal: AbortSignal.timeout(1000),
      requestId: 'semantic-no-audit-test',
      maxContextChars: 1000,
      catalog,
      restore: (value) => value,
    },
  ), /REGISTERED_TOOL_UNAUTHORIZED/);
});

test('SQL analytics is registered only when the Atomic service is ready and the semantic capability is enabled', async () => {
  const atomicSqlAnalytics = { isReady: true };
  const semanticAnalytics = { discover: async () => ({ domains: [] }) } as any;
  const enabled = createAgentToolRegistry({ typegraph: {} as any, semanticAnalytics, atomicSqlAnalytics: atomicSqlAnalytics as any,
    capabilities: { semanticAnalytics: true, rag: false, mcp: false, customTools: false } });
  const catalog = await enabled.catalog(principal);
  assert.ok(catalog.some(({ id }) => id === 'sql_analytics'));
  assert.ok(!catalog.some(({ id }) => ['semantic_discover', 'semantic_query', 'semantic_explain'].includes(id)));
  const disabled = createAgentToolRegistry({ typegraph: {} as any, atomicSqlAnalytics: atomicSqlAnalytics as any,
    capabilities: { semanticAnalytics: false, rag: false, mcp: false, customTools: false } });
  assert.ok(!(await disabled.catalog(principal)).some(({ id }) => id === 'sql_analytics'));
});

test('SQL analytics requires a self-contained task and forwards it to the query runner', async () => {
  const atomicSqlAnalytics = { isReady: true };
  let receivedTask: string | undefined;
  const registry = createAgentToolRegistry({ typegraph: {} as any, atomicSqlAnalytics: atomicSqlAnalytics as any,
    capabilities: { semanticAnalytics: true, rag: false, mcp: false, customTools: false } });
  const catalog = await registry.catalog(principal);
  const entry = catalog.find(({ id }) => id === 'sql_analytics')!;
  assert.deepEqual((entry.input as any).required, ['task']);
  const result = await registry.execute({ id: 'sql_analytics', args: { task: 'Total daily reports for November.' } }, {
    principal, signal: AbortSignal.timeout(1000), requestId: 'sql-contract-test', maxContextChars: 1000,
    catalog, audit: async () => undefined, restore: (value) => value,
    runSqlAnalytics: async (task) => {
      receivedTask = task;
      return { columns: [{ name: 'total', type: 'number', classification: 'AGGREGATE' }],
        rows: [{ total: '2' }], rowCount: 1, execution: { status: 'completed' } };
    },
  });
  assert.equal(result.status, 'executed');
  assert.equal(receivedTask, 'Total daily reports for November.');
  assert.equal((result as any).result.execution.evidence.completeness, 'not_assessed');
});

test('semantic comparison schema follows Cube timeDimension semantics', () => {
  const schema = builtinToolSchemas.semantic_query.shape.query;
  assert.equal(schema.safeParse({ timeDimensions: [{
    dimension: 'DailyReports.reportDate',
    compareDateRange: [['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30']],
  }] }).success, true);
  assert.equal(schema.safeParse({ compareDateRange: [['2026-10-01', '2026-10-31']] }).success, false);
});

test('Cube HTTP 400 becomes sanitized recoverable semantic query evidence', async () => {
  const service = new SemanticAnalyticsService() as any;
  service.server = {};
  service.secret = 'test-secret';
  service.databaseName = 'atomic_ai_test';
  const originalFetch = globalThis.fetch;
  const requests: Array<{ url: string; body?: any }> = [];
  globalThis.fetch = async (input: any, init?: any) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(init.body).query : undefined;
    requests.push({ url, body });
    if (url.endsWith('/meta')) return new Response(JSON.stringify({ cubes: [{
      name: 'DailyReports',
      measures: [{ name: 'DailyReports.reportCount', title: 'Report count', type: 'number' }],
      dimensions: [{ name: 'DailyReports.reportDate', title: 'Report date', type: 'time' }],
    }] }), { status: 200 });
    return new Response(JSON.stringify({
      error: 'Invalid query field timeDimensions[0].compareDateRange for value "2026-11-30"; SELECT secret FROM private_table',
    }), { status: 400 });
  };
  try {
    const result = await service.query({
      measures: ['DailyReports.reportCount'],
      timeDimensions: [{ dimension: 'DailyReports.reportDate', compareDateRange: [
        ['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30'],
      ] }],
    });
    assert.equal(result.execution.status, 'invalid');
    assert.equal(result.execution.error.code, 'SEMANTIC_QUERY_INVALID');
    assert.equal(result.execution.error.fieldPath, 'timeDimensions[0].compareDateRange');
    assert.doesNotMatch(JSON.stringify(result), /2026-11-30|SELECT secret|private_table/);
    assert.deepEqual(requests[1]?.body, {
      measures: ['DailyReports.reportCount'],
      timeDimensions: [{ dimension: 'DailyReports.reportDate', compareDateRange: [
        ['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30'],
      ] }],
      limit: 20,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Cube transport failures become bounded, privacy-safe semantic execution failures', async () => {
  const service = new SemanticAnalyticsService() as any;
  service.databaseName = 'atomic_ai_test';
  service.discover = async () => ({ domains: [{ name: 'DailyReports', measures: [{ name: 'DailyReports.reportCount' }], dimensions: [], segments: [] }] });
  service.request = async () => { throw new TypeError('private host and credentials'); };
  const result = await service.query({ measures: ['DailyReports.reportCount'] });
  assert.equal(result.execution.status, 'failed');
  assert.equal(result.execution.error.code, 'SEMANTIC_QUERY_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(result), /private host|credentials/);
});

test('semantic database target requires a configured PostgreSQL host and database', () => {
  assert.equal(
    validateSemanticDatabaseTarget('postgres://reader:secret@localhost/atomic_ai_test?schema=public').searchParams.has('schema'),
    false,
  );
  assert.throws(() => validateSemanticDatabaseTarget('not a URL'), /SEMANTIC_DATABASE_URL_INVALID/);
  assert.throws(() => validateSemanticDatabaseTarget('https://localhost/atomic_ai_test'), /SEMANTIC_DATABASE_URL_MUST_USE_POSTGRES/);
  assert.throws(() => validateSemanticDatabaseTarget('postgres://reader:secret@other/atomic_ai_test'), /SEMANTIC_DATABASE_TARGET_NOT_ALLOWLISTED/);
});

test('custom GET retries only temporary upstream failures with a bounded attempt count', async () => {
  let attempts = 0;
  const result = await retryTransientCustomGet(async () => {
    attempts++;
    if (attempts < 3) throw new CustomToolError('HTTP_STATUS', 503);
    return 'ok';
  }, new AbortController().signal);
  assert.equal(result, 'ok');
  assert.equal(attempts, 3);

  attempts = 0;
  await assert.rejects(
    retryTransientCustomGet(async () => {
      attempts++;
      throw new CustomToolError('HTTP_STATUS', 400);
    }, new AbortController().signal),
    /HTTP_STATUS/,
  );
  assert.equal(attempts, 1);
});

test('custom catalog discovers enabled integrations independently of request keywords', async () => {
  const rows = [
    dbTool(),
    { ...dbTool(), id: '11111111-1111-4111-8111-111111111111', name: 'disabled_tool', enabled: false },
    {
      ...dbTool(),
      id: '22222222-2222-4222-8222-222222222222',
      name: 'exchange_rate',
      description: 'Retrieve foreign exchange rates between currency codes.',
    },
  ];
  const prisma = {
    customToolConnectionProfile: profileModel,
    customTool: {
      findMany: async ({ where }: any) =>
        rows.filter((row) => (!where.enabled || row.enabled) && (!where.archivedAt || !row.archivedAt)),
    },
  };
  const tools = new BackendTools(prisma as unknown as PrismaService);
  const catalog = await tools.catalog(principal);
  assert.deepEqual(
    catalog.map((item) => item.id),
    ['custom_f9237c7864ae40df91c721e0915d2f15', 'custom_22222222222242228222222222222222'],
  );
  assert.equal((catalog[0] as any).version, 4);
  assert.equal(JSON.stringify(catalog).includes('secret-ref'), false);
  assert.equal(await tools.hasEnabledTools(principal), true);
  rows[1]!.enabled = true;
  assert.equal((await tools.catalog(principal)).length, 3);
  const empty = new BackendTools({ customTool: { findMany: async () => [] } } as unknown as PrismaService);
  assert.deepEqual(await empty.catalog(principal), []);
});

test('custom execution rechecks enabled/version and logs only bounded metadata on validation failure', async () => {
  const row = dbTool();
  const history: any[] = [];
  const prisma = {
    customToolConnectionProfile: profileModel,
    customTool: { findUnique: async () => row },
    customToolExecution: { create: async ({ data }: any) => history.push(data) },
  };
  const tools = new BackendTools(prisma as unknown as PrismaService);
  const call = {
    id: 'custom_f9237c7864ae40df91c721e0915d2f15',
    args: { query: 'private', extra: 'must-not-log' },
  };
  row.enabled = false;
  assert.equal(await tools.execute(call, principal), undefined);
  row.enabled = true;
  await assert.rejects(
      tools.execute(call, principal, undefined, undefined, { snapshotVersion: 3 }),
      /TOOL_CONFIGURATION_CHANGED/,
  );
  const validation: string[] = [];
  await assert.rejects(
      tools.execute(call, principal, undefined, undefined, {
        logicalRequestId: 'request-1',
        conversationId: '00000000-0000-4000-8000-000000000001',
        snapshotVersion: 4,
        onSchemaValidation: (outcome) => validation.push(outcome),
      }),
      /INVALID_ARGUMENTS/,
  );
  assert.deepEqual(validation, ['invalid']);
  assert.equal(history.length, 1);
  assert.equal(history[0].success, false);
  assert.equal(history[0].errorCategory, 'INVALID_ARGUMENTS');
  assert.equal(history[0].arguments, undefined);
  assert.equal('args' in history[0], false);
  assert.equal('output' in history[0], false);
});

test('custom execution persists only schema-validated, redacted arguments with the request id', async () => {
  const row = {
    ...dbTool(),
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', maxLength: 100 },
        apiKey: { type: 'string' },
        contact: { type: 'string' },
      },
      required: ['q', 'apiKey', 'contact'],
      additionalProperties: false,
    },
    queryMappings: { q: 'q' },
    path: '/../invalid',
    authSecretId: null,
  };
  const history: any[] = [];
  const prisma = {
    customToolConnectionProfile: profileModel,
    customTool: { findUnique: async () => row },
    customToolExecution: { create: async ({ data }: any) => history.push(data) },
  };
  const tools = new BackendTools(prisma as unknown as PrismaService);
  const query = 'ابحث عن cafés في İstanbul';
  const call = {
    id: 'custom_f9237c7864ae40df91c721e0915d2f15',
    args: { q: query, apiKey: 'private-key-value', contact: 'user@example.com' },
  };
  await assert.rejects(
    tools.execute(call, principal, undefined, undefined, { logicalRequestId: 'request-ar-1' }),
    /INVALID_PATH/,
  );
  assert.equal(history.length, 1);
  assert.equal(history[0].logicalRequestId, 'request-ar-1');
  assert.deepEqual(history[0].arguments, { q: query, apiKey: '[redacted]', contact: '[redacted]' });
  assert.equal(JSON.stringify(history[0]).includes('private-key-value'), false);
});

test('owner-created full-endpoint tools generate parameter schemas and encrypt optional credentials', async () => {
  const previousKey = process.env.LLM_CREDENTIALS_ENCRYPTION_KEY;
  process.env.LLM_CREDENTIALS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  const stored: any = { secrets: [], tool: null };
  const prisma = {
    $transaction: async (run: (tx: any) => Promise<any>) =>
      run({
        customToolSecret: { create: async ({ data }: any) => stored.secrets.push(data) },
        customTool: {
          create: async ({ data }: any) => {
            stored.tool = {
              ...dbTool(),
              ...data,
              id: toolId,
              authSecretId: stored.secrets[0]?.id ?? null,
              enabled: false,
            };
            return stored.tool;
          },
        },
        auditLog: { create: async () => undefined },
      }),
  };
  try {
    const tools = new BackendTools(prisma as unknown as PrismaService);
    const result = await tools.createCustomTool(
      {
        name: 'weather_lookup',
        description: 'Look up current weather.',
        endpoint: 'https://8.8.8.8/v1/weather',
        parameters: [
          {
            name: 'city',
            type: 'string',
            required: true,
            description: 'City to look up',
            queryParameter: 'q',
          },
        ],
        auth: { headerName: 'X-API-Key', secret: 'test-secret-value-123' },
      },
      'owner',
      'tenant-1',
    );
    assert.equal(stored.tool.endpointUrl, 'https://8.8.8.8/v1/weather');
    assert.equal(stored.tool.authHeaderName, 'X-API-Key');
    assert.equal(stored.tool.authPrefix, null);
    assert.deepEqual(stored.tool.inputSchema.required, ['city']);
    assert.deepEqual(stored.tool.queryMappings, { q: 'city' });
    assert.equal(stored.tool.outputSchema.additionalProperties, true);
    assert.equal(decryptCredential(stored.secrets[0]), 'test-secret-value-123');
    assert.equal(stored.secrets[0].ciphertext.includes('test-secret-value-123'), false);
    assert.deepEqual(
      (tools as any).executor.redactCredential({ response: 'echo test-secret-value-123' }, 'test-secret-value-123'),
      { response: 'echo [redacted]' },
    );
    assert.equal(result.authSecretConfigured, true);
    assert.equal(result.authHeaderName, 'X-API-Key');
    assert.equal(JSON.stringify(result).includes('test-secret-value-123'), false);
  } finally {
    if (previousKey === undefined) delete process.env.LLM_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.LLM_CREDENTIALS_ENCRYPTION_KEY = previousKey;
  }
});

test('custom tool updates preserve, replace, and explicitly remove authentication transactionally', async () => {
  const previousKey = process.env.LLM_CREDENTIALS_ENCRYPTION_KEY;
  process.env.LLM_CREDENTIALS_ENCRYPTION_KEY = Buffer.alloc(32, 8).toString('base64');
  let row: any = {
    ...dbTool(),
    endpointUrl: 'https://8.8.8.8/v1/weather',
    connectionProfile: 'direct',
    authHeaderName: 'Authorization',
    authPrefix: 'Bearer ',
    authSecretId: 'old-secret',
    effectClassification: 'READ_ONLY',
  };
  const secrets = new Map<string, any>([
    ['old-secret', { ...encryptCredential('old-access-token'), id: 'old-secret' }],
  ]);
  let failAudit = false;
  const prisma: any = {
    customTool: {
      findFirst: async () => ({ ...row }),
      update: async ({ data }: any) => {
        row = { ...row, ...data, configurationVersion: row.configurationVersion + 1 };
        return { ...row };
      },
    },
    customToolSecret: {},
    $transaction: async (run: (tx: any) => Promise<any>) => {
      const oldRow = { ...row },
        oldSecrets = new Map(secrets);
      const tx = {
        customToolSecret: {
          create: async ({ data }: any) => secrets.set(data.id, data),
          delete: async ({ where }: any) => secrets.delete(where.id),
        },
        customTool: {
          update: async ({ data }: any) => {
            row = { ...row, ...data, configurationVersion: row.configurationVersion + 1 };
            return { ...row };
          },
        },
        auditLog: {
          create: async () => {
            if (failAudit) throw new Error('audit failed');
          },
        },
      };
      try {
        return await run(tx);
      } catch (error) {
        row = oldRow;
        secrets.clear();
        for (const [key, value] of oldSecrets) secrets.set(key, value);
        throw error;
      }
    },
  };
  const updateInput: any = {
    name: 'customer_search',
    description: 'Search authorized CRM customers.',
    endpoint: 'https://8.8.8.8/v1/weather',
    parameters: [{ name: 'query', type: 'string' }],
  };
  try {
    const tools = new BackendTools(prisma);
    const preserved = await tools.updateCustomTool(toolId, updateInput, 'owner', 'tenant-1');
    assert.equal(row.authHeaderName, 'Authorization');
    assert.equal(row.authPrefix, 'Bearer ');
    assert.equal(decryptCredential(secrets.get('old-secret')!), 'old-access-token');
    assert.equal(preserved.authSecretConfigured, true);
    const restartedTools = new BackendTools(prisma);
    const loadedAfterRestart = await restartedTools.getCustomTool(toolId, 'tenant-1');
    assert.equal(loadedAfterRestart.authHeaderName, 'Authorization');
    assert.equal(loadedAfterRestart.authPrefix, 'Bearer ');
    assert.equal(loadedAfterRestart.authSecretConfigured, true);

    await tools.updateCustomTool(
      toolId,
      { ...updateInput, auth: { headerName: 'X-API-Key', prefix: 'Token ' } },
      'owner',
      'tenant-1',
    );
    assert.equal(row.authHeaderName, 'X-API-Key');
    assert.equal(row.authPrefix, 'Token ');
    assert.equal(decryptCredential(secrets.get('old-secret')), 'old-access-token');

    const rotated = await tools.updateCustomTool(
      toolId,
      {
        ...updateInput,
        auth: { headerName: 'Authorization', prefix: 'Bearer ', secret: 'new-access-token' },
      },
      'owner',
      'tenant-1',
    );
    assert.equal(decryptCredential(secrets.get(row.authSecretId)), 'new-access-token');
    assert.equal(secrets.has('old-secret'), false);
    assert.equal(JSON.stringify(rotated).includes('new-access-token'), false);

    failAudit = true;
    await assert.rejects(
      tools.updateCustomTool(
        toolId,
        {
          ...updateInput,
          auth: { headerName: 'X-API-Key', secret: 'failed-replacement' },
        },
        'owner',
        'tenant-1',
      ),
      /audit failed/,
    );
    assert.equal(decryptCredential(secrets.get(row.authSecretId)), 'new-access-token');

    failAudit = false;
    const removed = await tools.updateCustomTool(toolId, { ...updateInput, auth: null }, 'owner', 'tenant-1');
    assert.equal(row.authHeaderName, null);
    assert.equal(row.authPrefix, null);
    assert.equal(row.authSecretId, null);
    assert.equal(removed.authSecretConfigured, false);
    assert.equal(secrets.size, 0);
    assert.equal(row.effectClassification, 'READ_ONLY');
  } finally {
    if (previousKey === undefined) delete process.env.LLM_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.LLM_CREDENTIALS_ENCRYPTION_KEY = previousKey;
  }
});

test('static credentials remain redacted when profile request validation fails', async () => {
  const previousKey = process.env.LLM_CREDENTIALS_ENCRYPTION_KEY;
  process.env.LLM_CREDENTIALS_ENCRYPTION_KEY = Buffer.alloc(32, 6).toString('base64');
  const encrypted = encryptCredential('fresh-access-token');
  const row = {
    ...dbTool(),
    path: '/../blocked',
    endpointUrl: null,
    authHeaderName: 'Authorization',
    authPrefix: 'Bearer ',
    authSecretId: 'persisted-secret',
    authSecret: { id: 'persisted-secret', ...encrypted },
  };
  const history: any[] = [];
  try {
    const tools = new BackendTools({
      customToolConnectionProfile: profileModel,
      customTool: { findUnique: async () => row },
      customToolExecution: { create: async ({ data }: any) => history.push(data) },
    } as unknown as PrismaService);
    await assert.rejects(
      tools.execute({ id: `custom_${toolId.replaceAll('-', '')}`, args: { query: 'active' } }, principal),
      /INVALID_PATH/,
    );
    assert.equal(history.length, 1);
    assert.equal(JSON.stringify(history).includes('fresh-access-token'), false);
  } finally {
    if (previousKey === undefined) delete process.env.LLM_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.LLM_CREDENTIALS_ENCRYPTION_KEY = previousKey;
  }
});

test('custom tool authentication encryption misconfiguration returns a sanitized error without writing', async () => {
  const previousKey = process.env.LLM_CREDENTIALS_ENCRYPTION_KEY;
  let writes = 0;
  const prisma: any = {
    $transaction: async () => {
      writes++;
    },
  };
  try {
    const tools = new BackendTools(prisma);
    for (const key of [undefined, 'invalid-key']) {
      if (key === undefined) delete process.env.LLM_CREDENTIALS_ENCRYPTION_KEY;
      else process.env.LLM_CREDENTIALS_ENCRYPTION_KEY = key;
      await assert.rejects(
        tools.createCustomTool(
          {
            name: 'weather_lookup',
            description: 'Look up current weather.',
            endpoint: 'https://8.8.8.8/weather',
            parameters: [],
            auth: { headerName: 'Authorization', prefix: 'Bearer ', secret: 'access-token-value' },
          },
          'owner',
          'tenant-1',
        ),
        (error: any) =>
          error.getStatus() === 503 && error.message === 'CUSTOM_TOOL_ENCRYPTION_NOT_CONFIGURED',
      );
    }
    assert.equal(writes, 0);
  } finally {
    if (previousKey === undefined) delete process.env.LLM_CREDENTIALS_ENCRYPTION_KEY;
    else process.env.LLM_CREDENTIALS_ENCRYPTION_KEY = previousKey;
  }
});

test('direct endpoint tools remain discoverable without a connection profile', async () => {
  const row = { ...dbTool(), endpointUrl: 'https://api.example.com/weather', connectionProfile: 'direct' };
  const prisma = { customTool: { findMany: async () => [row] } };
  const tools = new BackendTools(prisma as unknown as PrismaService);
  const catalog = await tools.catalog(principal);
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0]?.id, 'custom_f9237c7864ae40df91c721e0915d2f15');
});

test('tool catalogs stay within entry and UTF-8 prompt-size bounds', async () => {
  const rows = Array.from({ length: 100 }, (_, index) => ({
    ...dbTool(),
    id: `a${String(index).padStart(7, '0')}-1111-4111-8111-111111111111`,
    name: `tool_${String(index).padStart(3, '0')}`,
    endpointUrl: 'https://api.example.com/test',
    connectionProfile: 'direct',
  }));
  const tools = new BackendTools({ customTool: { findMany: async () => rows } } as unknown as PrismaService);
  const catalog = await tools.catalog(principal);
  assert.ok(catalog.length <= 48);
  assert.ok(Buffer.byteLength(JSON.stringify(catalog), 'utf8') <= 24_000);
});
