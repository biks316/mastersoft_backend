import { describe, expect, it } from "vitest";
import { pythonProjectHasNoTests, testFilesWithoutTests } from "./test-files.js";

describe("test file checks", () => {
  it("finds test files that define no test function (the failing customer case)", () => {
    const files = [
      { path: "app.py", content: "app = Flask(__name__)\n" },
      { path: "test_app.py", content: "from flask import Flask\napp = Flask(__name__)\n" },
    ];
    expect(testFilesWithoutTests(files)).toEqual(["test_app.py"]);
    expect(pythonProjectHasNoTests(files)).toBe(true);
  });

  it("passes a project with a test function, including async tests", () => {
    const files = [
      { path: "app.py", content: "" },
      { path: "tests/test_api.py", content: "def test_ok():\n    assert True\n" },
      { path: "tests/test_async.py", content: "async def test_async():\n    pass\n" },
    ];
    expect(testFilesWithoutTests(files)).toEqual([]);
    expect(pythonProjectHasNoTests(files)).toBe(false);
  });

  it("does not check non-Python projects", () => {
    expect(pythonProjectHasNoTests([{ path: "src/Main.java", content: "class Main {}" }])).toBe(false);
  });

  it("matches *_test.py names too", () => {
    expect(testFilesWithoutTests([{ path: "api_test.py", content: "x = 1\n" }])).toEqual(["api_test.py"]);
  });
});
