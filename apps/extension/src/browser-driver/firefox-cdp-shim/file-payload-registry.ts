/**
 * Short-lived in-memory registry mapping daemon `staged_path` strings to inline
 * file payloads supplied by the daemon for Firefox `tool.upload` calls.
 *
 * Registered only for the duration of one `handleUpload` invocation and cleared
 * in its `finally` block so file bytes are never retained across calls.
 */
export interface StagedFilePayload {
  name: string;
  mimeType: string;
  bytesBase64: string;
}

const stagedPayloads = new Map<string, StagedFilePayload>();

export function registerStagedFilePayloads(
  files: ReadonlyArray<{
    staged_path?: string;
    name: string;
    bytes_base64?: string;
    mime_type?: string;
  }>,
): () => void {
  const keys: string[] = [];
  for (const file of files) {
    if (!file.staged_path || typeof file.bytes_base64 !== "string") continue;
    stagedPayloads.set(file.staged_path, {
      name: file.name || file.staged_path.split(/[\\/]/).pop() || "file",
      mimeType: file.mime_type || "application/octet-stream",
      bytesBase64: file.bytes_base64,
    });
    keys.push(file.staged_path);
  }
  return () => {
    for (const key of keys) {
      stagedPayloads.delete(key);
    }
  };
}

export function resolveStagedFilePayload(path: string): StagedFilePayload | undefined {
  return stagedPayloads.get(path);
}
