import { describe, expect, it } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { FRAMEWORKS, frameworkById, mergePythonRequirements, springStarterUrl } from "./frameworks.js";
import { extractStarter } from "./starter.js";

describe("Python requirements", () => {
  it("uses the framework pins and drops the versions the model chose", () => {
    const text = mergePythonRequirements("flask==2.0.1\nWerkzeug>=2.0\nrequests==2.25.1\nflask-cors\n", { flask: "3.0.3", werkzeug: "3.0.4" });
    expect(text.split("\n").filter(Boolean)).toEqual(["flask==3.0.3", "werkzeug==3.0.4", "flask-cors", "requests"]);
  });

  it("works with no model file and ignores options and URLs", () => {
    expect(mergePythonRequirements(null, { django: "5.1.2" })).toBe("django==5.1.2\n");
    expect(mergePythonRequirements("-r base.txt\ngit+https://example.com/x\nnumpy\n", {})).toBe("numpy\n");
  });
});

describe("frameworks", () => {
  it("lists the Python frameworks with pins, and Spring Boot with a build tool", () => {
    expect(frameworkById("flask")?.pins).toMatchObject({ flask: "3.0.3" });
    expect(frameworkById("spring-boot-gradle")?.buildTool).toBe("gradle");
    expect(FRAMEWORKS.filter((f) => f.runnable).every((f) => f.language === "python")).toBe(true);
    expect(frameworkById("nope")).toBeUndefined();
  });

  it("builds the start.spring.io URL for Maven and Gradle", () => {
    expect(springStarterUrl("maven")).toContain("type=maven-project");
    expect(springStarterUrl("gradle")).toContain("type=gradle-project");
  });
});

describe("starter zip", () => {
  it("returns text files and skips binary and unsafe entries", () => {
    const zip = zipSync({
      "app/pom.xml": strToU8("<project/>"),
      "app/src/main/java/App.java": strToU8("class App {}"),
      "app/.mvn/wrapper.jar": new Uint8Array([0xff, 0xfe, 0x00, 0x80]),
    });
    const files = extractStarter(zip).map((f) => f.path).sort();
    expect(files).toEqual(["app/pom.xml", "app/src/main/java/App.java"]);
  });
});

describe("Python requirements from the code", () => {
  it("adds a package the code imports even when the model's requirements.txt leaves it out", () => {
    const text = mergePythonRequirements("flask==2.0.1\n", { flask: "3.0.3" }, ["Flask-SQLAlchemy"]);
    expect(text.split("\n").filter(Boolean)).toEqual(["flask==3.0.3", "flask-sqlalchemy"]);
  });
});
