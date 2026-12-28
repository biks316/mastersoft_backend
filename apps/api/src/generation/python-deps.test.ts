import { describe, expect, it } from "vitest";
import { thirdPartyPackages } from "./python-deps.js";

describe("thirdPartyPackages", () => {
  it("finds the package the code imports that the model left out, with its pip name", () => {
    const packages = thirdPartyPackages([
      { path: "models.py", content: "from flask_sqlalchemy import SQLAlchemy\nfrom flask import Flask\n" },
      { path: "app.py", content: "import os\nfrom models import db\n" },
    ]);
    expect(packages).toEqual(["Flask-SQLAlchemy", "flask"]);
  });

  it("skips the standard library, the project's own modules and folders", () => {
    const packages = thirdPartyPackages([
      { path: "models.py", content: "import json, sys\nfrom typing import List\n" },
      { path: "app.py", content: "from models import x\nfrom services.billing import y\n" },
      { path: "services/billing.py", content: "import requests\n" },
    ]);
    expect(packages).toEqual(["requests"]);
  });

  it("reads only the first name of a dotted import, and ignores comments and non-Python files", () => {
    const packages = thirdPartyPackages([
      { path: "app.py", content: "# import fake_pkg\nimport yaml.loader\nfrom dotenv import load_dotenv\n" },
      { path: "notes.md", content: "import nothing\n" },
    ]);
    expect(packages).toEqual(["PyYAML", "python-dotenv"]);
  });

  it("finds imports inside functions too", () => {
    const packages = thirdPartyPackages([{ path: "app.py", content: "def f():\n    import httpx\n" }]);
    expect(packages).toEqual(["httpx"]);
  });
});
