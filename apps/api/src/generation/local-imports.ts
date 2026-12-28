// Checks that every import of the project's own modules points at a file that exists in the generated
// set. A generated file that imports a module nobody wrote fails at run time, and nothing else notices.
// Python only. Third-party and standard-library imports are not checked here.

export interface UnresolvedImport {
  path: string;
  line: number;
  statement: string;
  /** The dotted module that does not exist, e.g. "app.database". */
  target: string;
}

/** Dotted module names a file set provides: every file, and every folder that holds files (namespace packages). */
export function moduleNames(paths: string[]): Set<string> {
  const modules = new Set<string>();
  for (const path of paths) {
    if (!path.endsWith(".py")) continue;
    let name = path.slice(0, -".py".length);
    if (name.endsWith("/__init__")) name = name.slice(0, -"/__init__".length);
    const parts = name.split("/");
    for (let i = 1; i <= parts.length; i++) modules.add(parts.slice(0, i).join("."));
  }
  return modules;
}

const RELATIVE_FROM = /^\s*from\s*(\.+)\s*([A-Za-z_][\w.]*)?\s+import\b/;
const ABSOLUTE_FROM = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\b/;
const ABSOLUTE_IMPORT = /^\s*import\s+([A-Za-z_][\w.]*)/;

/** The package a file belongs to, as dotted parts. A top-level file belongs to no package. */
function packageParts(path: string): string[] {
  const parts = path.split("/");
  parts.pop();
  return parts;
}

export function findUnresolvedImports(files: Array<{ path: string; content: string }>): UnresolvedImport[] {
  const modules = moduleNames(files.map((f) => f.path));
  const localTop = new Set([...modules].map((m) => m.split(".")[0] ?? ""));
  const problems: UnresolvedImport[] = [];

  for (const file of files) {
    if (!file.path.endsWith(".py")) continue;
    const pkg = packageParts(file.path);
    file.content.split("\n").forEach((line, index) => {
      if (line.trimStart().startsWith("#")) return;
      const report = (target: string) => problems.push({ path: file.path, line: index + 1, statement: line.trim(), target });

      const relative = RELATIVE_FROM.exec(line);
      if (relative) {
        const level = relative[1]?.length ?? 1;
        if (level - 1 > pkg.length) return report(relative[0].trim());
        const base = pkg.slice(0, pkg.length - (level - 1));
        const name = relative[2];
        if (name === undefined) return; // `from . import x` names attributes of a package; not checked here
        const target = [...base, ...name.split(".")].join(".");
        if (!modules.has(target)) report(target);
        return;
      }

      const absolute = ABSOLUTE_FROM.exec(line) ?? ABSOLUTE_IMPORT.exec(line);
      if (absolute) {
        const name = absolute[1] ?? "";
        const top = name.split(".")[0] ?? "";
        if (localTop.has(top) && !modules.has(name)) report(name);
      }
    });
  }
  return problems;
}
