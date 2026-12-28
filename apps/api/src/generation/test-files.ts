// The sandbox runs pytest on every Python project. pytest exits 5 ("no tests ran") when no test function
// exists, which the sandbox reports as a failed run. A test file that only holds app code is one example.

const TEST_FUNCTION = /^\s*(async\s+)?def\s+test_\w*\s*\(/m;

/** Python test files: test_*.py or *_test.py. */
export function isPythonTestFile(path: string): boolean {
  const name = path.split("/").pop() ?? "";
  return path.endsWith(".py") && (name.startsWith("test_") || name.endsWith("_test.py"));
}

/** Test files that define no test function. */
export function testFilesWithoutTests(files: Array<{ path: string; content: string }>): string[] {
  return files.filter((f) => isPythonTestFile(f.path) && !TEST_FUNCTION.test(f.content)).map((f) => f.path);
}

/** True for a Python project that has no test function in any of its test files. Other frameworks are not checked. */
export function pythonProjectHasNoTests(files: Array<{ path: string; content: string }>): boolean {
  if (!files.some((f) => f.path.endsWith(".py"))) return false;
  return !files.some((f) => isPythonTestFile(f.path) && TEST_FUNCTION.test(f.content));
}
