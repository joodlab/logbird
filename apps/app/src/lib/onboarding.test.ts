import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';
import { firstEventCopy, firstEventToast } from './onboarding';

const list = vi.fn();
vi.mock('@/lib/api/client', () => ({ api: { projects: { list: () => list() } } }));

const { activeWorkspaceHasProjects } = await import('./onboarding');
const { keys } = await import('./api/queries');

describe('first-project wizard after creating or switching a workspace', () => {
  it('ignores a fresh-looking project list cached for the previous workspace', async () => {
    const queryClient = new QueryClient();
    // The shell fetched workspace A's projects a moment ago (well inside the 30 s staleTime)…
    queryClient.setQueryData(keys.projects, [{ id: 'proj_a', name: 'Workspace A project' }]);
    // …then the person created workspace B, which has no project yet.
    list.mockResolvedValueOnce([]);
    expect(await activeWorkspaceHasProjects(queryClient)).toBe(false);
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('sends established workspaces to the in-shell dialog', async () => {
    list.mockResolvedValueOnce([{ id: 'proj_b', name: 'Workspace B project' }]);
    expect(await activeWorkspaceHasProjects(new QueryClient())).toBe(true);
  });

  it('keeps the wizard reachable when the list cannot be read', async () => {
    list.mockRejectedValueOnce(new Error('offline'));
    expect(await activeWorkspaceHasProjects(new QueryClient({ defaultOptions: { queries: { retry: false } } }))).toBe(false);
  });
});

describe('firstEventCopy', () => {
  it('never claims the integration works for a test event sent from the console, in the toast or the card', () => {
    const copy = firstEventCopy('logbird-test');
    expect(copy).toEqual({
      toastTitle: 'Test event received',
      toastDescription: 'Now send one from your backend.',
      cardTitle: 'Test event received. Now send one from your backend.',
    });
    expect(Object.values(copy).join(' ')).not.toMatch(/works/i);
  });

  it('says an integration event works', () => {
    expect(firstEventCopy('booking-service')).toEqual({
      toastTitle: 'First event received',
      toastDescription: 'Your integration works.',
      cardTitle: 'First event received',
    });
    // Another Logbird-generated source is not called a test event.
    expect(firstEventCopy('logbird-import').cardTitle).toBe('Event from Logbird received. Now send one from your backend.');
    expect(firstEventCopy(null).cardTitle).toBe('First event received');
  });

  it('never asks for a backend event once the backend has sent one (#238)', () => {
    const copy = firstEventCopy('logbird-test', true);
    expect(copy.toastTitle).toBe('Test event received');
    expect(copy.toastDescription).toBe('Your backend has sent events since.');
    expect(copy.cardTitle).toBe('Test event received. Your backend has sent events since.');
    expect(Object.values(copy).join(' ')).not.toMatch(/send one from your backend/i);
  });

  it('builds the arrival toast from the setup state the card reads', () => {
    const test = { source: 'logbird-test' } as never;
    expect(firstEventToast({ firstEvent: test, lastEventAt: '2026-11-23T10:00:00.000Z' }).description).toBe('Your backend has sent events since.');
    expect(firstEventToast({ firstEvent: test, lastEventAt: null }).description).toBe('Now send one from your backend.');
  });
});
