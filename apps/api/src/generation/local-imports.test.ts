import { describe, expect, it } from "vitest";
import { findUnresolvedImports, importedNames, moduleNames, packageRoot, rewriteBrokenRelativeImports } from "./local-imports.js";

describe("findUnresolvedImports", () => {
  it("reports a relative import of a module nobody generated, which is the FastAPI case", () => {
    const problems = findUnresolvedImports([
      { path: "app/crud.py", content: "Base = object()\n" },
      { path: "app/schemas.py", content: "from.database import Base\n" },
    ]);
    expect(problems).toEqual([{ path: "app/schemas.py", line: 1, statement: "from.database import Base", target: "app.database" }]);
  });

  it("passes when every local import resolves, including namespace folders and attributes", () => {
    const problems = findUnresolvedImports([
      { path: "app/main.py", content: "from app.api.v1.endpoints import books\nfrom app import crud\n" },
      { path: "app/crud.py", content: "from app.models import Book\n" },
      { path: "app/models.py", content: "" },
      { path: "app/api/v1/endpoints/books.py", content: "from app.crud import Base\n" },
    ]);
    expect(problems).toEqual([]);
  });

  it("resolves relative imports from a package folder", () => {
    const ok = findUnresolvedImports([
      { path: "pkg/__init__.py", content: "" },
      { path: "pkg/models.py", content: "" },
      { path: "pkg/routes.py", content: "from .models import Book\n" },
    ]);
    expect(ok).toEqual([]);
    const bad = findUnresolvedImports([
      { path: "pkg/__init__.py", content: "" },
      { path: "pkg/routes.py", content: "from .models import Book\n" },
    ]);
    expect(bad.map((p) => p.target)).toEqual(["pkg.models"]);
  });

  it("reports a relative import that climbs above the project root", () => {
    const problems = findUnresolvedImports([{ path: "app.py", content: "from ..x import y\n" }]);
    expect(problems).toHaveLength(1);
  });

  it("reports an absolute import of a project package that does not exist", () => {
    const problems = findUnresolvedImports([
      { path: "app/main.py", content: "from app.missing import thing\n" },
      { path: "app/crud.py", content: "" },
    ]);
    expect(problems.map((p) => p.target)).toEqual(["app.missing"]);
  });

  it("ignores third-party imports, comments and non-Python files", () => {
    const problems = findUnresolvedImports([
      { path: "app.py", content: "# from .nothing import x\nimport fastapi\nfrom sqlalchemy import Column\n" },
      { path: "README.md", content: "from .nothing import x\n" },
    ]);
    expect(problems).toEqual([]);
  });
});

describe("moduleNames", () => {
  it("lists modules, packages and folders with files", () => {
    expect([...moduleNames(["app/__init__.py", "app/api/v1/x.py", "main.py"])].sort()).toEqual(
      ["app", "app.api", "app.api.v1", "app.api.v1.x", "main"],
    );
  });
});

describe("importedNames", () => {
  it("reads the names an import brings in", () => {
    expect(importedNames("from.database import Base")).toEqual(["Base"]);
    expect(importedNames("from app.db import Base, get_db as db")).toEqual(["Base", "get_db"]);
    expect(importedNames("from x import (a, b)")).toEqual(["a", "b"]);
    expect(importedNames("import os")).toEqual(["os"]);
  });
});

describe("rewriteBrokenRelativeImports", () => {
  it("points a broken relative import at the one existing module with that name", () => {
    const fixed = rewriteBrokenRelativeImports([
      { path: "app/schemas.py", content: "" },
      { path: "app/models.py", content: "" },
      { path: "app/api/v1/endpoints/books.py", content: "from.schemas import Book\nfrom .models import Loan\n" },
    ]);
    expect(fixed.find((f) => f.path === "app/api/v1/endpoints/books.py")?.content).toBe(
      "from app.schemas import Book\nfrom app.models import Loan\n",
    );
    expect(findUnresolvedImports(fixed)).toEqual([]);
  });

  it("leaves an import alone when no module, or more than one, has its name", () => {
    const none = rewriteBrokenRelativeImports([{ path: "app/api/x.py", content: "from.database import Base\n" }]);
    expect(none[0]?.content).toBe("from.database import Base\n");
    const two = rewriteBrokenRelativeImports([
      { path: "a/schemas.py", content: "" },
      { path: "b/schemas.py", content: "" },
      { path: "app/api/x.py", content: "from.schemas import Base\n" },
    ]);
    expect(two.find((f) => f.path === "app/api/x.py")?.content).toBe("from.schemas import Base\n");
  });
});

describe("packageRoot", () => {
  it("returns the top-level package of a file", () => {
    expect(packageRoot("app/api/v1/x.py")).toBe("app");
    expect(packageRoot("main.py")).toBe("");
  });
});
