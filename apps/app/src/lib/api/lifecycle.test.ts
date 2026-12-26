import type { Safeguard, WorkspaceDeletion } from '@logbird/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { deletionHolds, lifecycleApi, readWorkspaceDeletion } from './lifecycle';

const safeguard = (patch: Partial<Safeguard> = {}): Safeguard => ({
  id: 'sg_1',
  projectId: 'p_1',
  storageLimitDays: null,
  kind: 'retention_lock',
  reason: 'Contract review',
  createdAt: '2026-12-01T00:00:00.000Z',
  createdBy: { id: 'u_1', name: 'Rowan' },
  releaseRequestedAt: null,
  releaseRequestedBy: null,
  releasedAt: null,
  releasedBy: null,
  ...patch,
});
const deletion: WorkspaceDeletion = {
  id: 'wd_1',
  workspaceId: 'ws_1',
  status: 'completed',
  requestedAt: '2026-12-01T00:00:00.000Z',
  completedAt: '2026-12-01T00:05:00.000Z',
  projects: { total: 2, deleted: 2 },
  error: null,
};
const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const refusal = (status: number, code: string) => answer(status, { error: { code, message: code } });

/** Answers in order, and records what was asked. */
function server(...answers: Response[]) {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    asked.push(`${init.method} ${url}${init.body ? ` ${init.body}` : ''}`);
    return answers.shift() ?? refusal(500, 'unexpected');
  });
  return asked;
}
afterEach(() => vi.unstubAllGlobals());

it('requests, withdraws and confirms a release on the routes the contract names', async () => {
  const asked = server(answer(200, safeguard()), answer(200, safeguard()), answer(200, safeguard()));
  for (const step of ['request', 'withdraw', 'confirm'] as const) await lifecycleApi.changeRelease('p_1', 'sg/1', step);
  expect(asked).toEqual([
    'POST /api/projects/p_1/safeguards/sg%2F1/release-request',
    'DELETE /api/projects/p_1/safeguards/sg%2F1/release-request',
    'POST /api/projects/p_1/safeguards/sg%2F1/release',
  ]);
});

it('sends the typed slug as the confirmation of a workspace deletion', async () => {
  const asked = server(answer(202, { ...deletion, status: 'pending', completedAt: null }));
  await lifecycleApi.deleteWorkspace('acme');
  expect(asked).toEqual(['POST /api/workspace/deletion {"confirm":"acme"}']);
});

it('reads a finished deletion by its id once the workspace is gone, and only then', async () => {
  const asked = server(refusal(403, 'forbidden'), answer(200, deletion));
  await expect(readWorkspaceDeletion('wd_1')).resolves.toMatchObject({ status: 'completed' });
  expect(asked).toEqual(['GET /api/workspace/deletion', 'GET /api/workspace/deletion?id=wd_1']);

  const unknown = server(refusal(403, 'forbidden'));
  await expect(readWorkspaceDeletion(undefined)).rejects.toMatchObject({ status: 403 });
  expect(unknown).toHaveLength(1);

  const broken = server(refusal(503, 'unavailable'));
  await expect(readWorkspaceDeletion('wd_1')).rejects.toMatchObject({ status: 503 });
  expect(broken).toHaveLength(1);
});

it('counts active locks and pauses as holds, not export approval or anything released', () => {
  const released = safeguard({ id: 'b', releasedAt: '2026-12-02T00:00:00.000Z' });
  const list = [safeguard({ id: 'a', kind: 'retention_pause' }), released, safeguard({ id: 'c', kind: 'export_approval' })];
  expect(deletionHolds(list).map((s) => s.id)).toEqual(['a']);
  expect(deletionHolds(undefined)).toEqual([]);
});
