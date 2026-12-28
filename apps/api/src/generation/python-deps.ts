// Finds the third-party packages a generated Python project imports, so requirements.txt can list
// them. The model's own requirements.txt is not trusted to be complete: an import that is missing
// from it fails with ModuleNotFoundError at run time.

/** Standard library top-level names. Anything here is never a pip package. */
const STDLIB = new Set([
  "__future__", "abc", "argparse", "array", "ast", "asyncio", "base64", "bisect", "builtins", "calendar", "codecs",
  "collections", "concurrent", "configparser", "contextlib", "copy", "csv", "ctypes", "dataclasses", "datetime",
  "decimal", "difflib", "email", "enum", "errno", "fnmatch", "fractions", "functools", "gc", "getpass", "gettext",
  "glob", "gzip", "hashlib", "heapq", "hmac", "html", "http", "importlib", "inspect", "io", "ipaddress", "itertools",
  "json", "locale", "logging", "math", "mimetypes", "multiprocessing", "numbers", "operator", "os", "pathlib",
  "pickle", "platform", "pprint", "queue", "random", "re", "secrets", "select", "shlex", "shutil", "signal", "socket",
  "sqlite3", "ssl", "stat", "statistics", "string", "struct", "subprocess", "sys", "tarfile", "tempfile", "textwrap",
  "threading", "time", "timeit", "tkinter", "traceback", "types", "typing", "unicodedata", "unittest", "urllib",
  "uuid", "warnings", "weakref", "xml", "zipfile", "zlib",
]);

/** Import names whose pip package has a different name. Keys are the names used in `import` lines. */
export const IMPORT_TO_PACKAGE: Record<string, string> = {
  flask_sqlalchemy: "Flask-SQLAlchemy",
  flask_migrate: "Flask-Migrate",
  flask_login: "Flask-Login",
  flask_wtf: "Flask-WTF",
  flask_cors: "Flask-Cors",
  flask_restful: "Flask-RESTful",
  flask_marshmallow: "flask-marshmallow",
  dotenv: "python-dotenv",
  yaml: "PyYAML",
  jwt: "PyJWT",
  bs4: "beautifulsoup4",
  PIL: "Pillow",
  sklearn: "scikit-learn",
  cv2: "opencv-python",
  dateutil: "python-dateutil",
  multipart: "python-multipart",
  psycopg2: "psycopg2-binary",
  MySQLdb: "mysqlclient",
  magic: "python-magic",
};

const IMPORT_LINE = /^\s*import\s+([A-Za-z_][\w.]*(?:\s*,\s*[A-Za-z_][\w.]*)*)/;
const FROM_LINE = /^\s*from\s+([A-Za-z_][\w.]*)\s+import\b/;

/**
 * Top-level package names that the project imports from outside itself, mapped to pip names.
 * Local modules (files or folders in the project) and the standard library are excluded.
 */
export function thirdPartyPackages(files: Array<{ path: string; content: string }>): string[] {
  const local = new Set<string>();
  for (const f of files) {
    const first = f.path.split("/")[0] ?? "";
    local.add(f.path.includes("/") ? first : f.path.replace(/\.py$/, ""));
  }

  const found = new Set<string>();
  for (const f of files) {
    if (!f.path.endsWith(".py")) continue;
    for (const line of f.content.split("\n")) {
      const names: string[] = [];
      const plain = IMPORT_LINE.exec(line);
      if (plain) names.push(...(plain[1] ?? "").split(",").map((n) => (n.trim().split(".")[0] ?? "")));
      const from = FROM_LINE.exec(line);
      if (from) names.push(from[1]?.split(".")[0] ?? "");
      for (const name of names) {
        if (!name || STDLIB.has(name) || local.has(name)) continue;
        found.add(IMPORT_TO_PACKAGE[name] ?? name);
      }
    }
  }
  return [...found].sort();
}
