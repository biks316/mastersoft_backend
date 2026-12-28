import { describe, expect, it } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { FRAMEWORKS, frameworkById, mergePythonRequirements, springStarterUrl } from "./frameworks.js";
import { extractStarter } from "./starter.js";

describe("Python requirements", () => {
  it("uses the framework pins and drops the versions the model chose", () => {
    const text = mergePythonRequirements("flask==2.0.1\nWerkzeug>=2.0\nrequests==2.25.1\nflask-cors\n", { flask: "3.0.3", werkzeug: "3.0.4" }, ["requests", "flask-cors"]);
    expect(text.split("\n").filter(Boolean)).toEqual(["flask==3.0.3", "werkzeug==3.0.4", "flask-cors", "requests"]);
  });

  it("drops a model-listed package the code never imports, unless it is a runtime or test tool", () => {
    expect(mergePythonRequirements("numpy\ngunicorn\npytest\n", {})).toBe("gunicorn\npytest\n");
    expect(mergePythonRequirements("numpy\n", {}, ["numpy"])).toBe("numpy\n");
  });

  it("works with no model file and ignores options and URLs", () => {
    expect(mergePythonRequirements(null, { django: "5.1.2" })).toBe("django==5.1.2\n");
    expect(mergePythonRequirements("-r base.txt\ngit+https://example.com/x\nnumpy\n", {}, ["numpy"])).toBe("numpy\n");
  });

  it("does not turn stray words the model wrote into packages (the failing customer file)", () => {
    const modelText = "flask==3.0.3\nwerkzeug==3.0.4\napp\napp-run\nflask-sqlalchemy\nfrom\nif\n";
    const text = mergePythonRequirements(modelText, { flask: "3.0.3", werkzeug: "3.0.4" }, ["flask_sqlalchemy"].map((n) => n.replace("_", "-")));
    expect(text).toBe("flask==3.0.3\nwerkzeug==3.0.4\nflask-sqlalchemy\n");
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
