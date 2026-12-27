// @vitest-environment happy-dom
import type { EvidenceRequest } from '@logbird/contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.stubGlobal('fetch', fetchMock);

import { ApiRequestError } from './errors';
import { downloadEvidence, evidenceApi, exportFileName, manifestProblem, requestActions } from './evidence';

const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const person = (id: string) => ({ id, name: id });
const EXPORT_ID = '0d0f6f3c-0b1e-4c7a-9c55-2f1f8f1f0a11';

const request = (fields: Partial<EvidenceRequest> = {}): EvidenceRequest => ({
  id: 'req_1',
  projectId: 'prj',
  format: 'jsonl-evidence',
  from: '2026-12-01T00:00:00.000Z',
  to: '2026-12-20T00:00:00.000Z',
  q: '',
  reason: 'Dispute SUP-1',
  status: 'pending',
  requestedBy: person('usr_asker'),
  scheduleId: null,
  createdAt: '2026-12-20T09:00:00.000Z',
  decidedBy: null,
  decidedAt: null,
  decisionNote: null,
  expiresAt: null,
  lastExportId: null,
  lastExportedAt: null,
  ...fields,
});
const asker = { userId: 'usr_asker', isAdmin: true };
const otherAdmin = { userId: 'usr_admin', isAdmin: true };
const member = { userId: 'usr_member', isAdmin: false };

afterEach(() => fetchMock.mockReset());

describe('what a person can do with an evidence request', () => {
  it('lets another owner or admin decide a pending request, never its requester', () => {
    expect(requestActions(request(), asker)).toEqual({ decide: false, download: false, cancel: true });
    expect(requestActions(request(), otherAdmin)).toEqual({ decide: true, download: false, cancel: true });
    expect(requestActions(request(), member)).toEqual({ decide: false, download: false, cancel: false });
  });

  it('lets only the requester download an approved request', () => {
    const approved = request({ status: 'approved', decidedBy: person('usr_admin') });
    expect(requestActions(approved, asker).download).toBe(true);
    expect(requestActions(approved, otherAdmin)).toEqual({ decide: false, download: false, cancel: true });
    expect(requestActions(approved, member).download).toBe(false);
  });

  it.each(['rejected', 'canceled', 'expired'] as const)('offers nothing on a %s request', (status) => {
    expect(requestActions(request({ status }), asker)).toEqual({ decide: false, download: false, cancel: false });
    expect(requestActions(request({ status }), otherAdmin)).toEqual({ decide: false, download: false, cancel: false });
  });
});

describe('evidence requests over HTTP', () => {
  it('approves and rejects by path, with a note only when one was written', async () => {
    fetchMock.mockImplementation(async () => answer(request({ status: 'approved' })));
    await evidenceApi.requests.decide('prj', 'req_1', 'approve', '  ');
    await evidenceApi.requests.decide('prj', 'req/1', 'reject', ' Too wide ');
    const [first, second] = fetchMock.mock.calls;
    expect(first?.[0]).toBe('/api/projects/prj/evidence-requests/req_1/approve');
    expect(JSON.parse(first?.[1].body)).toEqual({});
    expect(second?.[0]).toBe('/api/projects/prj/evidence-requests/req%2F1/reject');
    expect(JSON.parse(second?.[1].body)).toEqual({ note: 'Too wide' });
    expect(second?.[1].method).toBe('POST');
  });

  it('reads the lists out of their envelopes', async () => {
    fetchMock.mockImplementationOnce(async () => answer({ data: [request()] }));
    expect(await evidenceApi.requests.list('prj')).toEqual([request()]);
    fetchMock.mockImplementationOnce(async () => answer({ data: [] }));
    expect(await evidenceApi.schedules.list('prj')).toEqual([]);
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/api/projects/prj/evidence-requests', '/api/projects/prj/evidence-schedules']);
  });

  it('deletes a schedule, which the server answers without a body', async () => {
    fetchMock.mockImplementationOnce(async () => new Response(null, { status: 204 }));
    await expect(evidenceApi.schedules.remove('prj', 'sch_1')).resolves.toEqual({ ok: true });
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect([init.method, url]).toEqual(['DELETE', '/api/projects/prj/evidence-schedules/sch_1']);
  });

  it('keeps the server’s code when the requester tries to decide their own request', async () => {
    fetchMock.mockImplementationOnce(async () => answer({ error: { code: 'second_person_required', message: 'Someone else must decide.' } }, 403));
    const refusal: unknown = await evidenceApi.requests.decide('prj', 'req_1', 'approve', '').catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(ApiRequestError);
    expect(refusal).toMatchObject({ status: 403, code: 'second_person_required' });
  });
});

describe('downloading an approved request', () => {
  it('asks for exactly the request, with no parameters of its own, and names the file after the export', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:evidence');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function click(this: HTMLAnchorElement) {
      saved.push(this.download);
    });
    fetchMock.mockImplementationOnce(async () => new Response('{}\n', { headers: { 'X-Logbird-Export-Id': EXPORT_ID } }));
    const seen = vi.fn();
    await downloadEvidence('prj', request({ status: 'approved' }), new AbortController().signal, seen);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/projects/prj/evidence-requests/req_1/export');
    expect(seen).toHaveBeenCalledWith(EXPORT_ID);
    expect(saved).toEqual([`logbird-events-${EXPORT_ID}-evidence.jsonl`]);
  });

  it('saves nothing when the approval is gone', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    fetchMock.mockImplementationOnce(async () => answer({ error: { code: 'evidence_request_not_approved', message: 'Not approved.' } }, 409));
    const refusal = await downloadEvidence('prj', request({ status: 'approved' }), new AbortController().signal, vi.fn()).catch((error) => error);
    expect(refusal.code).toBe('evidence_request_not_approved');
    expect(click).not.toHaveBeenCalled();
  });

  it('refuses a response that does not name its export', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    fetchMock.mockImplementationOnce(async () => new Response('{}\n'));
    await expect(downloadEvidence('prj', request({ status: 'approved' }), new AbortController().signal, vi.fn())).rejects.toThrow(
      /record identifier/,
    );
    expect(click).not.toHaveBeenCalled();
  });
});

describe('file names and manifest refusals', () => {
  it.each([
    ['jsonl', `logbird-events-${EXPORT_ID}.jsonl`],
    ['csv', `logbird-events-${EXPORT_ID}.csv`],
    ['jsonl-evidence', `logbird-events-${EXPORT_ID}-evidence.jsonl`],
  ] as const)('names a %s export', (format, name) => {
    expect(exportFileName(EXPORT_ID, format)).toBe(name);
  });

  it.each([
    ['manifest_unavailable', 404, /not signed/],
    ['export_pending', 409, /still being recorded/],
    ['export_not_completed', 409, /did not complete/],
  ] as const)('explains %s', (code, status, text) => {
    expect(manifestProblem(new ApiRequestError(status, code, 'server words'))).toMatch(text);
  });

  it('falls back to the server’s words', () => {
    expect(manifestProblem(new ApiRequestError(403, 'forbidden', 'You cannot read this export.'))).toBe('You cannot read this export.');
  });
});
