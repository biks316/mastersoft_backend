// A flat Python project (no package, so no __init__.py) imports its sibling modules by name:
// `from models import Book`. A relative import such as `from .models import Book` only works inside a
// package, so in a flat project it fails when the file runs or when pytest collects it.
// Generated projects are flat, so the rewrite below runs on every Python file set.

const RELATIVE_IMPORT = /^(\s*)from\s*\.([A-Za-z_]\w*)\s+import\b/gm;

/**
 * Rewrites `from .name import` to `from name import` in files of a flat Python project, when `name.py`
 * is one of the project's files. A project that has any __init__.py is a package, so it is left as is.
 */
export function fixFlatPythonImports(files: Array<{ path: string; content: string }>): Array<{ path: string; content: string }> {
  const paths = files.map((f) => f.path);
  if (paths.some((p) => p === "__init__.py" || p.endsWith("/__init__.py"))) return files;

  const topLevel = new Set(
    paths.filter((p) => p.endsWith(".py") && !p.includes("/")).map((p) => p.slice(0, -".py".length)),
  );
  if (topLevel.size === 0) return files;

  return files.map((f) => {
    if (!f.path.endsWith(".py")) return f;
    const content = f.content.replace(RELATIVE_IMPORT, (match, indent: string, name: string) =>
      topLevel.has(name) ? `${indent}from ${name} import` : match,
    );
    return content === f.content ? f : { ...f, content };
  });
}
