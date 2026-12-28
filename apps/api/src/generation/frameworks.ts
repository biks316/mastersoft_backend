import { fixFlatPythonImports } from "./python-imports.js";
import { thirdPartyPackages } from "./python-deps.js";
// The frameworks a project can be generated for. Versions are pinned here, so generated code never
// depends on pins the model chose. Python projects get their requirements from these pins.

export interface FrameworkInfo {
  id: string;
  label: string;
  language: "python" | "java" | "node";
  /** One line for the picker, to help the user choose. */
  summary: string;
  /** Pinned versions for Python packages. Anything else the code imports is installed unpinned. */
  pins: Record<string, string>;
  /** Spring Boot projects start from start.spring.io, so the build file and app class already exist. */
  buildTool?: "maven" | "gradle";
  /** Whether the sandbox can run this project. Only Python is supported today. */
  runnable: boolean;
}

export const FRAMEWORKS: readonly FrameworkInfo[] = [
  {
    id: "flask",
    label: "Flask",
    language: "python",
    summary: "Small Python web app. Good default for APIs and simple services.",
    pins: { flask: "3.0.3", werkzeug: "3.0.4" },
    runnable: true,
  },
  {
    id: "fastapi",
    label: "FastAPI",
    language: "python",
    summary: "Typed Python APIs with automatic request validation and docs.",
    pins: { fastapi: "0.115.0", uvicorn: "0.30.6", pydantic: "2.9.2" },
    runnable: true,
  },
  {
    id: "django",
    label: "Django",
    language: "python",
    summary: "Full Python web framework with admin, ORM and auth built in.",
    pins: { django: "5.1.2" },
    runnable: true,
  },
  {
    id: "spring-boot-maven",
    label: "Spring Boot (Maven)",
    language: "java",
    summary: "Java service from start.spring.io, built with Maven.",
    pins: {},
    buildTool: "maven",
    runnable: false,
  },
  {
    id: "spring-boot-gradle",
    label: "Spring Boot (Gradle)",
    language: "java",
    summary: "Java service from start.spring.io, built with Gradle.",
    pins: {},
    buildTool: "gradle",
    runnable: false,
  },
  {
    id: "express",
    label: "Express (Node.js)",
    language: "node",
    summary: "Node.js web API. Generated without a starter project.",
    pins: {},
    runnable: false,
  },
];

export const FRAMEWORK_IDS = FRAMEWORKS.map((f) => f.id) as [string, ...string[]];

export function frameworkById(id: string | undefined): FrameworkInfo | undefined {
  return FRAMEWORKS.find((f) => f.id === id);
}

/** Normalises a Python package name, so "Flask_Cors" and "flask-cors" match. */
function packageName(raw: string): string {
  return raw.toLowerCase().replace(/[_.]+/g, "-");
}

/**
 * Builds requirements.txt from the framework pins plus the packages the model listed.
 * Versions the model chose are dropped: pinned packages use the framework pins, and the rest install latest.
 */
/** Packages a project may need at run time or in tests without importing them in the code. */
const RUNTIME_TOOLS = new Set(["gunicorn", "uvicorn", "pytest", "pytest-asyncio", "pytest-cov"]);

export function mergePythonRequirements(
  modelText: string | null,
  pins: Record<string, string>,
  /** Packages the code imports. Each one is listed, even when the model's file left it out. */
  required: readonly string[] = [],
): string {
  const pinned = new Map(Object.entries(pins).map(([name, version]) => [packageName(name), version]));
  const extras = new Set<string>();
  for (const name of required) {
    if (!pinned.has(packageName(name))) extras.add(packageName(name));
  }
  const imported = new Set(required.map((name) => packageName(name)));
  for (const rawLine of (modelText ?? "").split("\n")) {
    const line = rawLine.split("#")[0]?.trim() ?? "";
    if (!line || line.startsWith("-") || line.includes("://")) continue;
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(line);
    if (!match) continue;
    const name = packageName(match[1] ?? "");
    if (pinned.has(name)) continue;
    // The model's file is not trusted: a word it wrote by mistake (from, if, app-run) is not a package.
    // Keep a line only when the code imports it or it is a common server or test tool.
    if (imported.has(name) || RUNTIME_TOOLS.has(name)) extras.add(name);
  }
  const lines = [...pinned.entries()].map(([name, version]) => `${name}==${version}`);
  lines.push(...[...extras].sort());
  return lines.join("\n") + "\n";
}

/** The start.spring.io URL for a starter project with web and validation support. */
export function springStarterUrl(buildTool: "maven" | "gradle"): string {
  const params = new URLSearchParams({
    type: buildTool === "maven" ? "maven-project" : "gradle-project",
    language: "java",
    bootVersion: "4.2.1",
    groupId: "com.example",
    artifactId: "app",
    name: "app",
    packageName: "com.example.app",
    javaVersion: "17",
    dependencies: "web,validation",
  });
  return `https://start.spring.io/starter.zip?${params.toString()}`;
}

/**
 * The files a project is stored with: the starter files first, then the generated files on top.
 * Python projects always get a requirements.txt built from the framework pins.
 */
export function finalizeFiles(
  base: Array<{ path: string; content: string }>,
  generated: Array<{ path: string; content: string }>,
  framework: FrameworkInfo,
): Array<{ path: string; content: string }> {
  let own = generated;
  if (framework.language === "python") {
    own = fixFlatPythonImports(own);
    const existing = own.find((f) => f.path === "requirements.txt");
    own = [
      ...own.filter((f) => f.path !== "requirements.txt"),
      { path: "requirements.txt", content: mergePythonRequirements(existing?.content ?? null, framework.pins, thirdPartyPackages(own)) },
    ];
  }
  const byPath = new Map<string, { path: string; content: string }>();
  for (const f of base) byPath.set(f.path, f);
  for (const f of own) byPath.set(f.path, f);
  return [...byPath.values()];
}
