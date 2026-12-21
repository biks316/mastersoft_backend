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
