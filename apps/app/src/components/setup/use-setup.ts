import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { toast } from 'sonner';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { keys } from '@/lib/api/queries';

/** Everything that changes setup state refreshes the project (setup, overview, keys…) and the workspace summary. */
export function useInvalidateSetup(projectId: string) {
  const queryClient = useQueryClient();
  return useCallback(
    () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: keys.project(projectId) }),
        queryClient.invalidateQueries({ queryKey: keys.workspaceSetup }),
      ]),
    [queryClient, projectId],
  );
}

export function useDismissSetup(projectId: string) {
  const invalidate = useInvalidateSetup(projectId);
  return useMutation({
    mutationFn: (dismissed: boolean) => api.projects.update(projectId, { setupDismissed: dismissed }),
    onSuccess: (_, dismissed) => {
      invalidate();
      // The sidebar's "Finish setup" hides with the checklist: Setup stays under Project settings and in ⌘K.
      if (dismissed) toast('Setup checklist hidden', { description: 'Show it again from Setup, under Project settings.' });
    },
    onError: (error) => toast.error('Could not update the checklist', { description: errorMessage(error) }),
  });
}

export function useReviewRetention(projectId: string) {
  const invalidate = useInvalidateSetup(projectId);
  return useMutation({
    mutationFn: () => api.projects.update(projectId, { retentionReviewed: true }),
    onSuccess: () => {
      invalidate();
      toast.success('Retention reviewed');
    },
    onError: (error) => toast.error('Could not save the review', { description: errorMessage(error) }),
  });
}

export function useSampleData(projectId: string) {
  const invalidate = useInvalidateSetup(projectId);
  const load = useMutation({
    mutationFn: () => api.projects.loadSampleData(projectId),
    onSuccess: (result) => {
      invalidate();
      toast.success(`Loaded ${result.inserted.toLocaleString()} sample events`, { description: 'They never count toward setup.' });
    },
    onError: (error) => toast.error('Could not load sample data', { description: errorMessage(error) }),
  });
  const remove = useMutation({
    mutationFn: () => api.projects.removeSampleData(projectId),
    onSuccess: () => {
      invalidate();
      toast.success('Sample data removed');
    },
    onError: (error) => toast.error('Could not remove sample data', { description: errorMessage(error) }),
  });
  return { load, remove };
}

export function useTestEvent(projectId: string) {
  const invalidate = useInvalidateSetup(projectId);
  return useMutation({
    mutationFn: async () => {
      const result = await api.events.testEvent(projectId);
      // A 202 can still reject the event individually; never report success for zero stored events.
      if (result.accepted < 1) throw new Error(result.rejected[0]?.reason ?? 'The test event was not stored.');
      return result;
    },
    onSuccess: () => {
      invalidate();
      toast.success('Test event sent');
    },
    onError: (error) => toast.error('Could not send the test event', { description: errorMessage(error) }),
  });
}
