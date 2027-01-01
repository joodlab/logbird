import { EXPORT_ID_HEADER, routes, WORKSPACE_EXPORT_EXCLUDED_HEADER } from '@logbird/contracts';
import { Button } from '@logbird/ui/components/ui/button';
import { DownloadIcon } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { SettingsSection } from '@/components/settings-section';
import { errorMessage, toApiError } from '@/lib/api/errors';
import { chooseZipFile, removeEmptyFile } from './save-target';

function excludedNote(projects: number) {
  if (!projects) return;
  return projects === 1
    ? 'The events of 1 project are not included: it needs export approval.'
    : `The events of ${projects} projects are not included: they need export approval.`;
}

function failureNote(error: unknown, started: boolean, unwritable: boolean) {
  if (unwritable) return 'The browser could not write to that file. Choose another place and try again.';
  if (error instanceof Error && error.name === 'QuotaExceededError') return 'There is not enough space on this device, so no file was saved.';
  return started ? 'The download stopped early and no file was saved. Workspace activity shows why.' : errorMessage(error);
}

function saveFromMemory(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  URL.revokeObjectURL(url);
}

async function downloadWorkspace() {
  const handle = await chooseZipFile(`logbird-workspace-${new Date().toISOString().slice(0, 10)}.zip`);
  if (handle === 'dismissed') return;
  const controller = new AbortController();
  const { signal } = controller;
  const cancel = { label: 'Cancel', onClick: () => controller.abort() };
  const notice = toast.loading('Preparing workspace export…', { cancel });
  let file: Awaited<ReturnType<NonNullable<typeof handle>['createWritable']>> | undefined;
  let started = false;
  try {
    // The browser writes to a temporary file and puts it in place only when the whole archive has arrived.
    file = await handle?.createWritable();
    const response = await fetch(routes.workspaceExport.path, { signal });
    if (!response.ok) throw await toApiError(response);
    started = true;
    toast.loading('Downloading workspace export…', { id: notice, cancel });
    if (file && response.body) await response.body.pipeTo(file, { signal });
    else saveFromMemory(await response.blob(), `logbird-workspace-${response.headers.get(EXPORT_ID_HEADER)}.zip`);
    toast.success('Workspace export ready', {
      id: notice,
      cancel: null,
      description: excludedNote(Number(response.headers.get(WORKSPACE_EXPORT_EXCLUDED_HEADER))),
    });
  } catch (error) {
    // A failed pipe has already discarded it.
    await file?.abort().catch(() => undefined);
    if (handle) await removeEmptyFile(handle);
    if (signal.aborted) {
      toast.dismiss(notice);
      toast.info('Workspace export canceled');
      return;
    }
    toast.error('Workspace export failed', { id: notice, cancel: null, description: failureNote(error, started, Boolean(handle && !file)) });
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
