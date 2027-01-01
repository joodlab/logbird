interface SaveHandle {
  createWritable: () => Promise<WritableStream<Uint8Array> & { abort: () => Promise<void> }>;
}
type SavePicker = (options: { suggestedName: string; types: { description: string; accept: Record<string, string[]> }[] }) => Promise<SaveHandle>;

/**
 * Asks where to save a ZIP, in browsers that can write a download straight to disk. Call it first thing in a click: the
 * browser refuses without one. Null: the browser can't, so keep the download in memory. 'dismissed': the person closed it.
 */
export async function chooseZipFile(suggestedName: string): Promise<SaveHandle | null | 'dismissed'> {
  const pick = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  if (!pick) return null;
  try {
    return await pick.call(window, { suggestedName, types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }] });
  } catch (error) {
    return error instanceof Error && error.name === 'AbortError' ? 'dismissed' : null;
  }
}
