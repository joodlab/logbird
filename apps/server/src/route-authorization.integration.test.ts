import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { purgeProject } from '@logbird/clickhouse';
import { prisma } from '@logbird/database';
import { expect, it, vi } from 'vitest';
import { app } from './app';
import { captureReport } from './capture-health-fixture';
import { clickhouse } from './clickhouse';
import { ingest } from './ingest';
import { generateApiKey } from './keys';
import { consoleMatrix } from './route-authorization.matrix';
import { drainTestAudit } from './test-audit';

// This suite tests authorization; rate limits have their own real-Redis suite.
// The per-file queue/rate namespace is isolated by test-services.ts.
vi.hoisted(() => {
  process.env.AUTH_RATE_LIMIT_PER_MINUTE = '10000';
  process.env.PUBLIC_RATE_LIMIT_PER_MINUTE = '10000';
});

it('denies anonymous and foreign-project requests through every concrete route; confines read/ingest keys', async () => {
  const users: string[] = [];
  const organizations: string[] = [];
  const projects: string[] = [];
  // Preserve ownership if the external RAM guard kills this process before finally can run.
  const recordFixture = (ids: Record<string, string>) => {
    if (process.env.LOGBIRD_AUTHZ_FIXTURE_LEDGER)
      appendFileSync(process.env.LOGBIRD_AUTHZ_FIXTURE_LEDGER, `${JSON.stringify({ ...ids, prefix: process.env.BULLMQ_PREFIX })}\n`);
  };
  const marker = `foreign-${randomUUID()}`;
  const eventId = `shared-id-${randomUUID()}`;
  const request = (path: string, method = 'GET', cookie = '', body?: unknown, key?: string) =>
    app.request(path, {
      method,
      headers: {
        cookie,
        Origin: process.env.APP_URL ?? 'http://localhost:4600',
        'Content-Type': 'application/json',
        ...(key ? { Authorization: `Bearer ${key}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  async function login() {
    const email = `matrix-${randomUUID()}@example.test`;
    expect((await request('/api/auth/email-otp/send-verification-otp', 'POST', '', { email, type: 'sign-in' })).status).toBe(200);
    const mailbox = await (await fetch(`${process.env.MAILPIT_URL ?? 'http://127.0.0.1:8025'}/api/v1/messages?limit=100`)).json();
    const message = mailbox.messages.find((m: { To: { Address: string }[] }) => m.To.some((t) => t.Address === email));
    expect(message).toBeTruthy();
    const content = await (await fetch(`${process.env.MAILPIT_URL ?? 'http://127.0.0.1:8025'}/api/v1/message/${message.ID}`)).json();
    const response = await request('/api/auth/sign-in/email-otp', 'POST', '', { email, otp: content.Text.match(/\b\d{6}\b/)?.[0] });
    expect(response.status).toBe(200);
    const { user } = await response.json();
    users.push(user.id);
    recordFixture({ userId: user.id });
    return {
      id: user.id as string,
      cookie: response.headers
        .getSetCookie()
        .map((v) => v.split(';')[0])
        .join('; '),
    };
  }
  try {
    const actor = await login();
    for (const name of ['QA Matrix allowed', 'QA Matrix foreign']) {
      const org = await prisma.organization.create({ data: { id: randomUUID(), name, slug: randomUUID(), createdAt: new Date() } });
      organizations.push(org.id);
      recordFixture({ organizationId: org.id });
      const project = await prisma.project.create({ data: { organizationId: org.id, name, slug: randomUUID() } });
      projects.push(project.id);
      recordFixture({ projectId: project.id, organizationId: org.id });
    }
    const [allowed, foreign] = projects;
    const [allowedOrganization, foreignOrganization] = organizations;
    if (!allowed || !foreign || !allowedOrganization || !foreignOrganization) throw new Error('Matrix fixtures were not created');
    const membership = await prisma.member.create({
      data: { id: randomUUID(), userId: actor.id, organizationId: allowedOrganization, role: 'owner', createdAt: new Date() },
    });
    await prisma.session.updateMany({ where: { userId: actor.id }, data: { activeOrganizationId: allowedOrganization } });
    for (const [index, project] of projects.entries()) {
      await ingest(project, {
        id: eventId,
        action: index ? marker : 'allowed.event',
        actor: { id: 'shared-actor', name: index ? marker : 'Allowed' },
        tenant: { id: 'shared-tenant' },
        targets: [
          { type: 'record:section', id: 'shared-record', name: index ? marker : 'Allowed section' },
          { type: 'record', id: 'section:shared-record', name: index ? marker : 'Allowed record' },
        ],
        context: { operationId: 'shared-operation' },
        metadata: { isolation: index ? marker : 'allowed' },
      });
    }
    const webhook = await prisma.webhookEndpoint.create({ data: { projectId: allowed, url: 'https://8.8.8.8/qa-matrix' } });
    const supportCase = await prisma.investigationCase.create({
      data: { projectId: allowed, title: 'QA matrix case', tenantId: 'shared-tenant', environment: 'production' },
    });
    const rule = await prisma.alertRule.create({
      data: {
        projectId: allowed,
        name: 'QA matrix',
        kind: 'match',
        condition: { quietMinutes: 15 },
        cooldownMinutes: 0,
        enabled: false,
        createdAt: new Date(),
        updatedAt: new Date(),
        activeFrom: new Date(),
      },
    });
    const range = { from: new Date(Date.now() - 3_600_000).toISOString(), to: new Date(Date.now() + 60_000).toISOString() };
    const evidenceExportId = '00000000-0000-4000-8000-000000000072';
    const evidence = await prisma.evidenceRequest.create({
      data: {
        projectId: allowed,
        format: 'jsonl',
        from: range.from,
        to: range.to,
        reason: 'QA matrix',
        requestedById: actor.id,
        requestedByName: 'QA requester',
        status: 'approved',
        decidedById: 'qa-other-person',
        decidedByName: 'QA approver',
        decidedAt: new Date(),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    });
    const pathFor = (pattern: string, project: string) => {
      const path = pattern
        .replace(':projectId', project)
        .replace(':eventId', eventId)
        .replace(':id', webhook.id)
        .replace(':caseId', supportCase.id)
        .replace(':ruleId', rule.id)
        .replace(':exportId', evidenceExportId)
        .replace(':requestId', evidence.id)
        .replace(':operationId', 'shared-operation')
        .replace(':kind', 'actor')
        .replace(':entityId', 'shared-actor')
        .replace(/:(?:keyId|viewId|linkId|invitationId|token|safeguardId|scheduleId)/g, 'unknown');
      return `${path}?${new URLSearchParams({ ...range, since: range.from, field: 'action', kind: path.endsWith('/preview') ? 'match' : 'actor', format: 'jsonl' })}`;
    };
    for (const [method, pattern, policy] of consoleMatrix) {
      const anonymous = await request(pathFor(pattern, allowed), method, '', method === 'GET' || method === 'DELETE' ? undefined : {});
      expect(anonymous.status, `anonymous ${method} ${pattern}`).toBe(policy === 'invitation-secret' ? 404 : policy === 'public' ? 200 : 401);
      await anonymous.text();
      if (!pattern.includes(':projectId')) continue;
      const response = await request(pathFor(pattern, foreign), method, actor.cookie, method === 'GET' || method === 'DELETE' ? undefined : {});
      expect(response.status, `foreign ${method} ${pattern}`).toBe(404);
      expect(await response.text()).not.toContain(marker);
      if (method !== 'GET') continue;
      const own = await request(pathFor(pattern, allowed), method, actor.cookie);
      expect(own.status, `own ${method} ${pattern}`).toBe(200);
      expect(await own.text()).not.toContain(marker);
    }
    const exportId = randomUUID();
    await prisma.auditOutbox.create({
      data: {
        id: `${exportId}-outcome`,
        namespace: process.env.BULLMQ_PREFIX ?? '{logbird}',
        stream: `ws:${foreignOrganization}`,
        payload: { action: 'export.failed', description: marker },
      },
    });
    const foreignOutcome = await request(`/api/workspace/exports/${exportId}`, 'GET', actor.cookie);
    expect(foreignOutcome.status).toBe(404);
    expect(await foreignOutcome.text()).not.toContain(marker);
    // A stale/forged active workspace must never turn into membership.
    await prisma.session.updateMany({ where: { userId: actor.id }, data: { activeOrganizationId: foreignOrganization } });
    expect((await request(`/api/workspace/exports/${exportId}`, 'GET', actor.cookie)).status).toBe(403);
    for (const [method, pattern] of consoleMatrix.filter(([method, path]) => method === 'GET' && path.includes(':projectId'))) {
      const response = await request(pathFor(pattern, foreign), method, actor.cookie);
      expect(response.status, `missing membership ${pattern}`).toBe(404);
      await response.text();
    }
    await prisma.session.updateMany({ where: { userId: actor.id }, data: { activeOrganizationId: allowedOrganization } });
    // The workspace must retain an owner while the actor exercises member-only access.
    const owner = await login();
    await prisma.member.create({
      data: { id: randomUUID(), userId: owner.id, organizationId: allowedOrganization, role: 'owner', createdAt: new Date() },
    });
    await prisma.member.update({ where: { id: membership.id }, data: { role: 'member' } });
    for (const [method, pattern] of consoleMatrix.filter(([, , policy]) => policy === 'admin' || policy === 'owner')) {
      const response = await request(pathFor(pattern, allowed), method, actor.cookie, method === 'GET' || method === 'DELETE' ? undefined : {});
      expect(response.status, `member ${method} ${pattern}`).toBe(403);
      await response.text();
    }
    const ingestKey = generateApiKey('ingest');
    const readKey = generateApiKey('read');
    for (const [kind, key] of [
      ['ingest', ingestKey],
      ['read', readKey],
    ] as const) {
      const { id } = await prisma.apiKey.create({ data: { projectId: allowed, name: 'QA matrix', kind, hash: key.hash, prefix: key.prefix } });
      // Only the key that ran an export reads its manifest.
      if (kind === 'read')
        await prisma.exportManifest.create({
          data: {
            exportId: evidenceExportId,
            namespace: process.env.BULLMQ_PREFIX ?? '{logbird}',
            organizationId: allowedOrganization,
            projectId: allowed,
            apiKeyId: id,
            kid: 'qa-matrix',
            jws: 'qa.matrix.manifest',
          },
        });
    }
    const compositeId = encodeURIComponent('record:section:shared-record');
    const entityPath = `/api/projects/${allowed}/entities/target/${compositeId}`;
    for (const [type, name] of [
      ['record:section', 'Allowed section'],
      ['record', 'Allowed record'],
    ] as const) {
      const response = await request(`${entityPath}/metadata?targetType=${encodeURIComponent(type)}`, 'GET', actor.cookie);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ kind: 'target', id: 'record:section:shared-record', type, name });
    }
    const unknownPath = `/api/projects/${allowed}/entities/target/${encodeURIComponent('record:section:missing')}`;
    const targetType = encodeURIComponent('record:section');
    const profileMissing = await request(`${unknownPath}?targetType=${targetType}`, 'GET', actor.cookie);
    const metadataMissing = await request(`${unknownPath}/metadata?targetType=${targetType}`, 'GET', actor.cookie);
    expect(profileMissing.status).toBe(404);
    expect(metadataMissing.status).toBe(404);
    expect(await metadataMissing.json()).toEqual(await profileMissing.json());
    for (const key of [ingestKey, readKey]) {
      const response = await request(`${entityPath}/metadata?targetType=record`, 'GET', '', undefined, key.secret);
      expect(response.status).toBe(401);
      await response.text();
    }
    for (const [method, pattern, policy] of consoleMatrix.filter(([, path, policy]) => path.startsWith('/v1/') && policy !== 'public')) {
      const ingestRoute = policy === 'ingest-key';
      const body =
        pattern === '/v1/viewer-tokens'
          ? { scope: { tenantId: 'qa-matrix' } }
          : pattern === '/v1/capture-health'
            ? captureReport('qa-matrix')
            : { action: 'key.scope' };
      const wrong = await request(
        pathFor(pattern, allowed),
        method,
        '',
        method === 'POST' ? body : undefined,
        ingestRoute ? readKey.secret : ingestKey.secret,
      );
      expect(wrong.status, `wrong key ${method} ${pattern}`).toBe(401);
      await wrong.text();
      const own = await request(
        `${pathFor(pattern, foreign)}&projectId=${foreign}&project_id=${foreign}`,
        method,
        '',
        method === 'POST' ? { ...body, projectId: foreign, project_id: foreign } : undefined,
        ingestRoute ? ingestKey.secret : readKey.secret,
      );
      // Unknown body fields are refused by the strict viewer-token schema; a key still never reaches another project.
      expect(own.status, `own ${method} ${pattern}`).toBe(ingestRoute ? 202 : method === 'POST' ? 422 : 200);
      expect(await own.text()).not.toContain(marker);
      if (method === 'POST' && !ingestRoute) {
        const minted = await request(pathFor(pattern, allowed), method, '', body, readKey.secret);
        expect(minted.status).toBe(201);
        await minted.text();
        continue;
      }
      const sql = await request(
        `${pathFor(pattern, allowed)}&lang=sql&q=1`,
        method,
        '',
        method === 'POST' ? body : undefined,
        ingestRoute ? ingestKey.secret : readKey.secret,
      );
      expect(sql.status).toBe(422);
      await sql.text();
    }
    const foreignRows = await (
      await clickhouse.query({
        query: 'SELECT action FROM events WHERE project_id={p:String}',
        query_params: { p: foreign },
        format: 'JSONEachRow',
      })
    ).json<{ action: string }>();
    expect(foreignRows).toEqual([{ action: marker }]);
    console.log(
      `Cloud matrix: ${consoleMatrix.length} concrete routes; anonymous, cross-project, membership, role and key-scope assertions completed against real services.`,
    );
  } finally {
    // The /v1/export case leaves export receipts and a lease: settle them before purging the workspace stream.
    for (const organization of organizations) await drainTestAudit(organization);
    for (const project of projects) await purgeProject(clickhouse, project);
    for (const organization of organizations) {
      await prisma.exportLease.deleteMany({ where: { workspaceId: organization } });
      await prisma.exportManifest.deleteMany({ where: { organizationId: organization } });
      await prisma.auditOutbox.deleteMany({ where: { stream: `ws:${organization}` } });
      await purgeProject(clickhouse, `ws:${organization}`);
      await prisma.organization.deleteMany({ where: { id: organization } });
    }
    await prisma.user.deleteMany({ where: { id: { in: users } } });
    for (const table of ['events', 'events_by_minute', 'entities', 'attribute_keys', 'event_ids']) {
      const remaining = await (
        await clickhouse.query({
          query: `SELECT count() AS n FROM ${table} WHERE project_id IN {projects:Array(String)}`,
          query_params: { projects: [...projects, ...organizations.map((id) => `ws:${id}`)] },
          format: 'JSONEachRow',
        })
      ).json<{ n: number }>();
      expect(Number(remaining[0]?.n), `fixture cleanup ${table}`).toBe(0);
    }
  }
}, 180_000);
