import { realpathSync } from "node:fs";
import path from "node:path";
import { resolveSessionPath } from "./session-reader";
import { isValidSessionId } from "./session-file-references-core";

const SESSION_FILE_SUFFIX = ".jsonl";

/**
 * Resolve an omp `local://<path>` artifact to its on-disk file.
 *
 * omp 19 puts spilled tool output and other session scratch files under
 * `<session-file-without-.jsonl>/local/`. That directory is outside the
 * filesystem roots `/api/files` normally exposes, so access is scoped by the
 * session id from the request rather than by the allowed-root list.
 */
export async function resolveSessionLocalFilePath(
  sessionId: string | null,
  relativePath: string,
): Promise<string | null> {
  if (!isValidSessionId(sessionId)) return null;
  const sessionPath = await resolveSessionPath(sessionId);
  if (!sessionPath?.endsWith(SESSION_FILE_SUFFIX)) return null;

  const artifactsDir = sessionPath.slice(0, -SESSION_FILE_SUFFIX.length);
  const root = path.join(artifactsDir, "local");
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized) return null;

  const segments = normalized.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) return null;

  const target = path.join(root, ...segments);
  try {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(target);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) return null;
    return realTarget;
  } catch {
    return null;
  }
}
