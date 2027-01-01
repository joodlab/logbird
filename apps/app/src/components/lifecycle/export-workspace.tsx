import { EXPORT_ID_HEADER, routes, WORKSPACE_EXPORT_EXCLUDED_HEADER } from '@logbird/contracts';
import { Button } from '@logbird/ui/components/ui/button';
import { DownloadIcon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { SettingsSection } from '@/components/settings-section';
import { errorMessage, toApiError } from '@/lib/api/errors';

function excludedNote(projects: number) {
  if (!projects) return;
  return projects === 1
    ? 'The events of 1 project are not included: it needs export approval.'
    : `The events of ${projects} projects are not included: they need export approval.`;
}

async function downloadWorkspace() {
  const controller = new AbortController();
  const cancel = { label: 'Cancel', onClick: () => controller.abort() };
  const notice = toast.loading('Preparing workspace export…', { cancel });
  let started = false;
  try {
    const response = await fetch(routes.workspaceExport.path, { signal: controller.signal });
    if (!response.ok) throw await toApiError(response);
    started = true;
    toast.loading('Downloading workspace export…', { id: notice, cancel });
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement('a');
    link.href = url;
    link.download = `logbird-workspace-${response.headers.get(EXPORT_ID_HEADER)}.zip`;
    link.click();
    URL.revokeObjectURL(url);
    toast.success('Workspace export ready', {
      id: notice,
      cancel: null,
      description: excludedNote(Number(response.headers.get(WORKSPACE_EXPORT_EXCLUDED_HEADER))),
    });
  } catch (error) {
    if (controller.signal.aborted) {
      toast.dismiss(notice);
      toast.info('Workspace export canceled');
      return;
    }
    toast.error('Workspace export failed', {
      id: notice,
      cancel: null,
      description: started ? 'The download stopped early and no file was saved. Workspace activity shows why.' : errorMessage(error),
    });
  }
}

/** Everything a workspace can take with it, for its owners. */
export function ExportWorkspaceSection() {
  const [busy, setBusy] = useState(false);
  return (
    <SettingsSection
      description="Download every project's events, settings and saved views, with the members and activity of this workspace. Events of projects that need export approval are left out."
      footer={
        <Button
          loading={busy}
          onClick={async () => {
            setBusy(true);
            await downloadWorkspace();
            setBusy(false);
          }}
          size="sm"
          variant="outline"
        >
          <DownloadIcon />
          Export workspace
        </Button>
      }
      title="Export workspace"
    />
  );
}
