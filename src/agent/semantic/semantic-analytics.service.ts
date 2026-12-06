import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool } from 'pg';
import type { Express } from 'express';
import { config } from '../../config.js';

type CubeServer = { initApp(app: Express): Promise<void>; beforeShutdown(): Promise<void>; shutdown(): Promise<void> };
type CubeMember = { name: string; type: string; title: string; description?: string };
type CubeMeta = { cubes?: Array<{ name: string; measures?: CubeMember[]; dimensions?: CubeMember[]; segments?: CubeMember[] }> };

const trustedDatabaseTargets = new Set([
  'localhost:5432/atomic_ai_test',
  '127.0.0.1:5432/atomic_ai_test',
  '[::1]:5432/atomic_ai_test',
]);

export function validateSemanticDatabaseTarget(connectionString: string) {
  let database: URL;
  try {
    database = new URL(connectionString);
  } catch {
    throw new Error('SEMANTIC_DATABASE_URL_INVALID');
  }
  if (!['postgres:', 'postgresql:'].includes(database.protocol)) throw new Error('SEMANTIC_DATABASE_URL_MUST_USE_POSTGRES');
  const target = `${database.hostname.toLowerCase()}:${database.port || '5432'}${database.pathname}`;
  if (!trustedDatabaseTargets.has(target)) throw new Error('SEMANTIC_DATABASE_TARGET_NOT_ALLOWLISTED');
  database.searchParams.delete('schema');
  return database;
}

const allowedRelations = new Set([
  'public.attendance_devamsiz_deliveries',
  'public.attendance_devamsiz_runs',
  'public.attendance_notification_recipients',
  'public.attendance_recipient_assignments',
  'public.daily_reports',
  'public.departments',
  'public.fm_monthly_records',
  'public.personnel',
  'report_assistant.reports',
]);

@Injectable()
export class SemanticAnalyticsService implements OnModuleInit, OnModuleDestroy {
  private server?: CubeServer;
  private secret?: string;
  private previousCubeDbType?: string;
  private ownsCubeDbType = false;
  private databaseName?: string;
  private readonly apiBase = `http://127.0.0.1:${config.port}/cubejs-api/v1`;

  async onModuleInit() {
    await this.initialize();
  }

  async initialize() {
    if (this.server) return;
    if (process.env.NODE_ENV === 'production' && config.semanticDatabaseUrl)
      throw new Error('SEMANTIC_ANALYTICS_PRODUCTION_DISABLED');
    const databaseUrl = config.semanticDatabaseUrl;
    if (!databaseUrl) return;
    const database = validateSemanticDatabaseTarget(databaseUrl);
    this.databaseName = decodeURIComponent(database.pathname.slice(1));
    await this.assertRestrictedRole(database.toString(), this.databaseName);

    if (process.env.CUBEJS_DB_TYPE && process.env.CUBEJS_DB_TYPE !== 'postgres')
      throw new Error('CUBEJS_DB_TYPE_CONFLICT');
    this.previousCubeDbType = process.env.CUBEJS_DB_TYPE;
    process.env.CUBEJS_DB_TYPE = 'postgres';
    this.ownsCubeDbType = true;
    try {
      this.secret = randomBytes(32).toString('hex');
      const CorePackage = await import('@cubejs-backend/server-core');
      const DriverPackage = await import('@cubejs-backend/postgres-driver');
      const Core = CorePackage.default as unknown as new (options: Record<string, unknown>) => CubeServer;
      const PostgresDriver = DriverPackage.PostgresDriver as new (options: Record<string, unknown>) => unknown;
      const createPostgresDriver = (context: { dataSource?: string; preAggregations?: boolean } = {}) => new PostgresDriver({
        ...context,
        host: database.hostname,
        port: Number(database.port || 5432),
        user: decodeURIComponent(database.username),
        password: decodeURIComponent(database.password),
        database: this.databaseName,
        readOnly: true,
        executionTimeout: 15,
        maxPoolSize: 4,
      });
      this.server = new Core({
        apiSecret: this.secret,
        basePath: '/cubejs-api',
        devServer: false,
        scheduledRefreshTimer: false,
        maxCompilerCacheKeepAlive: 0,
        cacheAndQueueDriver: 'memory',
        telemetry: false,
        logger: () => undefined,
        schemaPath: 'src/agent/semantic',
        driverFactory: createPostgresDriver,
        externalDriverFactory: () => createPostgresDriver({ dataSource: 'default', preAggregations: true }),
        checkAuth: async (_request: unknown, token?: string) => {
          if (!token || !this.isValidInternalToken(token)) throw new Error('UNAUTHORIZED');
          return { security_context: { service: 'icn-ai-semantic-tools' } };
        },
      });
    } catch (error) {
      this.restoreCubeDbType();
      throw error;
    }
  }

  async mount(app: Express) {
    await this.server?.initApp(app);
  }

  async onModuleDestroy() {
    try {
      await this.server?.beforeShutdown();
    } finally {
      try {
        await this.server?.shutdown();
      } finally {
        this.restoreCubeDbType();
      }
    }
  }

  private restoreCubeDbType() {
    if (!this.ownsCubeDbType) return;
    if (this.previousCubeDbType === undefined) delete process.env.CUBEJS_DB_TYPE;
    else process.env.CUBEJS_DB_TYPE = this.previousCubeDbType;
    this.ownsCubeDbType = false;
  }

  async discover(domain?: string) {
    const { cubes = [] } = await this.request<CubeMeta>('/meta');
    const absenceDomains = ['DevamsizRuns', 'DevamsizDeliveryGroups', 'DevamsizRecipientGroups'];
    const selected = domain === 'absence'
      ? cubes.filter((cube) => absenceDomains.includes(cube.name))
      : domain ? cubes.filter((cube) => cube.name === domain) : cubes;
    return {
      domains: selected.map(({ name, measures = [], dimensions = [], segments = [] }) => ({
        name,
        measures: measures.map(({ name, title, type, description }) => ({ name, title, type, description })),
        dimensions: dimensions.map(({ name, title, type, description }) => ({ name, title, type, description })),
        segments: segments.map(({ name, title, type, description }) => ({ name, title, type, description })),
      })),
      unsupported: {
        absenceEvents: 'Atomic fetches absence rows from TCentral but does not persist a complete normalized event table. DevamsizRuns and DevamsizDeliveryGroups expose only persisted run counts and notification snapshots; they cannot answer unique absent-person/day, recurrence, or absence-rate questions.',
        attendanceDataContract: 'Complete absence analytics require an Atomic-owned PostgreSQL event view with source event key, mapped personnel ID, work date, shift, department/company IDs, source status, and source completeness watermark. Email delivery snapshots are not a substitute.',
        productivity: 'Atomic does not define an authoritative productivity formula in the inspected daily-report calculations.',
        dailyLimitStatus: 'Atomic marks daily overtime source completeness unavailable; daily limit analytics are not exposed.',
        crossDomain: 'Daily-report and overtime facts have no verified shared relationship; cross-domain joins are disabled.',
        individualPersonnel: 'FM results are limited to aggregates by verified organization and occupation dimensions; individual identifiers are not exposed until Atomic authorization and masking mappings are verified.',
      },
    };
  }

  async explain(member: string) {
    const catalog = await this.discover();
    const found = catalog.domains.flatMap((cube) => [...cube.measures, ...cube.dimensions, ...cube.segments])
      .find((item) => item.name === member);
    return found
      ? { ...found, source: 'Atomic PostgreSQL semantic model', calculation: found.description ?? 'Stored Atomic source field.' }
      : { status: 'unsupported', member };
  }

  async query(query: Record<string, unknown>) {
    const domains = await this.discover();
    const members = [
      ...((query.measures as string[] | undefined) ?? []),
      ...((query.dimensions as string[] | undefined) ?? []),
      ...((query.segments as string[] | undefined) ?? []),
      ...(((query.timeDimensions as Array<{ dimension: string }> | undefined) ?? []).map((item) => item.dimension)),
      ...(((query.filters as Array<{ member: string }> | undefined) ?? []).map((item) => item.member)),
      ...Object.keys((query.order as Record<string, unknown> | undefined) ?? {}),
    ];
    const memberDomains = new Set(members.map((member) => member.split('.')[0]));
    if (memberDomains.size > 1) throw new Error('SEMANTIC_CROSS_DOMAIN_JOIN_UNVERIFIED');
    for (const member of members) {
      const known = domains.domains.some((cube) => [...cube.measures, ...cube.dimensions, ...cube.segments].some((item) => item.name === member));
      if (!known) throw new Error('SEMANTIC_MEMBER_UNAVAILABLE');
    }
    if (members.includes('DailyReports.metraj') && !this.hasCompatibleUnit(query))
      throw new Error('SEMANTIC_QUANTITY_REQUIRES_ONE_UNIT');
    const safeQuery = { ...query, limit: Math.min(100, Math.max(1, Number(query.limit) || 20)) };
    const startedAt = performance.now();
    const result = await this.request<{ data?: unknown[]; annotation?: unknown }>('/load', safeQuery);
    const data = result.data ?? [];
    return {
      data,
      annotation: result.annotation ?? {},
      query: safeQuery,
      source: { system: 'Atomic PostgreSQL', database: this.databaseName },
      execution: { status: 'completed', rowCount: data.length, latencyMs: Math.round(performance.now() - startedAt) },
    };
  }

  private hasCompatibleUnit(query: Record<string, unknown>) {
    if (((query.dimensions as string[] | undefined) ?? []).includes('DailyReports.unit')) return true;
    return ((query.filters as Array<{ member?: string; operator?: string; values?: string[] }> | undefined) ?? [])
      .some((filter) => filter.member === 'DailyReports.unit' && filter.operator === 'equals' && filter.values?.length === 1 && typeof filter.values[0] === 'string');
  }

  private async request<T>(endpoint: string, query?: unknown): Promise<T> {
    if (!this.server || !this.secret) throw new Error('SEMANTIC_ANALYTICS_DISABLED');
    const token = this.signInternalToken();
    const response = await fetch(`${this.apiBase}${endpoint}`, {
      method: query === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${token}`, ...(query === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(query === undefined ? {} : { body: JSON.stringify({ query }) }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`SEMANTIC_QUERY_FAILED_${response.status}`);
    return await response.json() as T;
  }

  private signInternalToken() {
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 30, security_context: { service: 'icn-ai' } })).toString('base64url');
    const content = `${header}.${payload}`;
    return `${content}.${createHmac('sha256', this.secret!).update(content).digest('base64url')}`;
  }

  private isValidInternalToken(token: string) {
    const [header, payload, signature, extra] = token.split('.');
    if (!header || !payload || !signature || extra) return false;
    const content = `${header}.${payload}`;
    const expected = createHmac('sha256', this.secret!).update(content).digest();
    let actual: Buffer;
    try { actual = Buffer.from(signature, 'base64url'); } catch { return false; }
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false;
    try {
      const claims = JSON.parse(Buffer.from(payload, 'base64url').toString());
      return claims.alg !== 'none' && Number(claims.exp) > Math.floor(Date.now() / 1000) && claims.security_context?.service === 'icn-ai';
    } catch { return false; }
  }

  private async assertRestrictedRole(connectionString: string, expectedDatabase: string) {
    const pool = new Pool({ connectionString, connectionTimeoutMillis: 3000, statement_timeout: 5000, max: 1 });
    try {
      await pool.query('BEGIN READ ONLY');
      const role = await pool.query(`
        SELECT current_database() AS database, r.rolsuper, r.rolcreatedb, r.rolcreaterole,
               r.rolreplication, r.rolbypassrls, r.rolinherit,
               EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid) AS has_role_memberships,
               pg_has_role(current_user, 'pg_read_all_data', 'MEMBER') AS broad_read,
               pg_has_role(current_user, 'pg_write_all_data', 'MEMBER') AS broad_write
        FROM pg_roles r WHERE r.rolname = current_user
      `);
      const current = role.rows[0];
      if (!current || current.database !== expectedDatabase || current.rolsuper || current.rolcreatedb ||
          current.rolcreaterole || current.rolreplication || current.rolbypassrls || current.rolinherit || current.has_role_memberships ||
          current.broad_read || current.broad_write)
        throw new Error('SEMANTIC_DATABASE_ROLE_TOO_PRIVILEGED');
      const access = await pool.query(`
        SELECT n.nspname || '.' || c.relname AS relation,
          has_table_privilege(current_user, c.oid, 'SELECT') OR has_any_column_privilege(current_user, c.oid, 'SELECT') AS readable,
          has_table_privilege(current_user, c.oid, 'INSERT') OR has_any_column_privilege(current_user, c.oid, 'INSERT') OR
          has_table_privilege(current_user, c.oid, 'UPDATE') OR has_any_column_privilege(current_user, c.oid, 'UPDATE') OR
          has_table_privilege(current_user, c.oid, 'DELETE') OR has_table_privilege(current_user, c.oid, 'TRUNCATE') OR
          has_table_privilege(current_user, c.oid, 'REFERENCES') OR has_table_privilege(current_user, c.oid, 'TRIGGER') AS writable
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'report_assistant') AND c.relkind IN ('r', 'v', 'm', 'p')
      `);
      for (const item of access.rows) {
        if ((item.readable || item.writable) && (!allowedRelations.has(item.relation) || item.writable))
          throw new Error('SEMANTIC_DATABASE_GRANTS_OUT_OF_SCOPE');
      }
      const required = [
        'report_assistant.reports', 'public.daily_reports', 'public.departments', 'public.fm_monthly_records', 'public.personnel',
        'public.attendance_devamsiz_deliveries', 'public.attendance_devamsiz_runs',
        'public.attendance_notification_recipients', 'public.attendance_recipient_assignments',
      ];
      if (required.some((relation) => !access.rows.some((row) => row.relation === relation && row.readable)))
        throw new Error('SEMANTIC_DATABASE_READ_GRANTS_MISSING');
      await pool.query('COMMIT');
    } catch (error) {
      await pool.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await pool.end();
    }
  }
}
