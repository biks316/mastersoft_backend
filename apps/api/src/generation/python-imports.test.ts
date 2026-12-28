import { describe, expect, it } from "vitest";
import { finalizeFiles, frameworkById } from "./frameworks.js";
import { fixFlatPythonImports } from "./python-imports.js";

describe("fixFlatPythonImports", () => {
  it("rewrites a relative import to a sibling module in a flat project, including the test file", () => {
    const files = [
      { path: "models.py", content: "class Book: ...\n" },
      { path: "routes.py", content: "from .models import Book\n" },
      { path: "test_models.py", content: "from.models import Book\n\ndef test_book():\n    assert Book\n" },
    ];
    const fixed = fixFlatPythonImports(files);
    expect(fixed.find((f) => f.path === "routes.py")?.content).toBe("from models import Book\n");
    expect(fixed.find((f) => f.path === "test_models.py")?.content).toMatch(/^from models import Book/);
  });

  it("keeps the indentation of an import inside a function", () => {
    const fixed = fixFlatPythonImports([
      { path: "models.py", content: "" },
      { path: "app.py", content: "def f():\n    from .models import x\n" },
    ]);
    expect(fixed.find((f) => f.path === "app.py")?.content).toBe("def f():\n    from models import x\n");
  });

  it("leaves a real package alone when it has an __init__.py", () => {
    const files = [
      { path: "app/__init__.py", content: "" },
      { path: "app/models.py", content: "" },
      { path: "app/routes.py", content: "from .models import Book\n" },
    ];
    expect(fixFlatPythonImports(files)).toEqual(files);
  });

  it("leaves a relative import alone when the named module is not in the project", () => {
    const files = [{ path: "app.py", content: "from .settings import SECRET\n" }];
    expect(fixFlatPythonImports(files)).toEqual(files);
  });

  it("does not touch non-Python files", () => {
    const files = [
      { path: "models.py", content: "" },
      { path: "notes.md", content: "from .models import Book\n" },
    ];
    expect(fixFlatPythonImports(files)[1]?.content).toBe("from .models import Book\n");
  });
});

describe("finalizeFiles with a Python framework", () => {
  it("fixes flat imports in the generated files before they are saved", () => {
    const flask = frameworkById("flask");
    if (!flask) throw new Error("flask framework missing");
    const out = finalizeFiles(
      [],
      [
        { path: "models.py", content: "class Book: ...\n" },
        { path: "app.py", content: "from .models import Book\n" },
        { path: "test_app.py", content: "from .models import Book\n" },
      ],
      flask,
    );
    expect(out.find((f) => f.path === "app.py")?.content).toBe("from models import Book\n");
    expect(out.find((f) => f.path === "test_app.py")?.content).toBe("from models import Book\n");
  });

  it("lists a package the code imports even when the model's requirements.txt leaves it out", () => {
    const flask = frameworkById("flask");
    if (!flask) throw new Error("flask framework missing");
    const out = finalizeFiles(
      [],
      [
        { path: "requirements.txt", content: "flask\n" },
        { path: "models.py", content: "from flask_sqlalchemy import SQLAlchemy\n" },
        { path: "app.py", content: "from models import db\n" },
      ],
      flask,
    );
    const requirements = out.find((f) => f.path === "requirements.txt")?.content ?? "";
    expect(requirements.split("\n")).toEqual(expect.arrayContaining(["flask==3.0.3", "flask-sqlalchemy"]));
  });
});
