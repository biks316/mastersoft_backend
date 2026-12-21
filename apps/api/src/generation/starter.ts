import { unzipSync } from "fflate";

export interface StarterFile {
  path: string;
  content: string;
}

/**
 * Reads a starter zip into text files. Binary files (for example the Gradle wrapper jar) are skipped,
 * because the stored result holds text only. Paths that try to leave the project are skipped too.
 */
export function extractStarter(zip: Uint8Array): StarterFile[] {
  const entries = unzipSync(zip);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const files: StarterFile[] = [];
  for (const [path, bytes] of Object.entries(entries)) {
    if (path.endsWith("/") || path.startsWith("/") || path.split("/").includes("..")) continue;
    try {
      files.push({ path, content: decoder.decode(bytes) });
    } catch {
      // Not text: skip it.
    }
  }
  return files;
}

/** Paths that may appear in a project: plain relative names only, no traversal. */
const SAFE_STARTER_PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[A-Za-z0-9._\-/]{1,300}$/;

export async function defaultFetchBytes(url: string): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok) throw new Error("starter_download_failed");
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Downloads a Spring Boot starter from start.spring.io and returns its text files, with the top
 * folder removed so paths are relative to the project.
 */
export async function loadSpringStarter(
  url: string,
  fetchBytes: (url: string) => Promise<Uint8Array> = defaultFetchBytes,
): Promise<StarterFile[]> {
  const bytes = await fetchBytes(url);
  return extractStarter(bytes).flatMap((f) => {
    const slash = f.path.indexOf("/");
    if (slash < 0) return [];
    const path = f.path.slice(slash + 1);
    return SAFE_STARTER_PATH.test(path) ? [{ path, content: f.content }] : [];
  });
}
