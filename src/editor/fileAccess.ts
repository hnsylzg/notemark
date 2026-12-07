/**
 * Runtime file-scope grants and durable text writes.
 *
 * Tauri dialogs add the path the user selected to the plugin scopes, but
 * command-line files, drag/drop files, persisted workspaces and recovery
 * drafts do not pass through a dialog. The backend command below grants the
 * exact document directory that the user explicitly opened. Folder navigation
 * can additionally authorize that path's direct parent one level at a time.
 */
export async function grantPathAccess(
  path: string | null | undefined,
  includeParent = true
): Promise<void> {
  if (!path || !("__TAURI_INTERNALS__" in window)) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("grant_path_access", { path, includeParent });
}

/** Authorize a system-enumerated root such as a Windows drive or Unix `/`. */
export async function grantRootAccess(path: string): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window)) return;
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("grant_root_access", { path });
}

/**
 * Write through the Rust command that:
 * - validates the target against the dynamic fs scope;
 * - writes and fsyncs a sibling temporary file;
 * - replaces the target atomically (MoveFileExW on Windows).
 */
export async function writeTextFileAtomic(
  path: string,
  content: string
): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window)) {
    throw new Error("原子保存仅在 NoteMark 桌面端可用。");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("atomic_write_text", { path, content });
}

/**
 * Read a file's raw bytes through the backend's binary IPC response.
 *
 * The fs plugin's readFile transfers bytes as a JSON number array: every byte
 * is serialized as text ("123,") and parsed element by element, so multi-MB
 * files become several times larger on the wire and slow to open. The backend
 * command returns raw bytes, which Tauri resolves to an ArrayBuffer.
 */
export async function readFileBytes(path: string): Promise<Uint8Array> {
  if (!("__TAURI_INTERNALS__" in window)) {
    throw new Error("读取文件仅在 NoteMark 桌面端可用。");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  const buffer = await invoke<ArrayBuffer>("read_file_bytes", { path });
  return new Uint8Array(buffer);
}

/** Atomically write binary or export data. */
export async function writeBytesAtomic(
  path: string,
  data: Uint8Array
): Promise<void> {
  if (!("__TAURI_INTERNALS__" in window)) {
    throw new Error("原子保存仅在 NoteMark 桌面端可用。");
  }
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("atomic_write_file", {
    path,
    data: Array.from(data),
  });
}

/** Open a local file/folder after backend authorization. */
export async function openAuthorizedPath(path: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("open_authorized_path", { path });
}

/** Reveal a local file/folder in the system file manager. */
export async function revealAuthorizedPath(path: string): Promise<void> {
  const { invoke } = await import("@tauri-apps/api/core");
  await invoke("reveal_authorized_path", { path });
}
