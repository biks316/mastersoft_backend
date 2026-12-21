import { zipSync, strToU8 } from "fflate";
import { describe, expect, it } from "vitest";
import { loadSpringStarter } from "./starter.js";

function fakeStarter(entries: Record<string, string>): (url: string) => Promise<Uint8Array> {
  const zip = zipSync(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)])));
  return async () => zip;
}

describe("loadSpringStarter", () => {
  it("returns project-relative text files and drops the top folder", async () => {
    const files = await loadSpringStarter(
      "https://example.test/starter.zip",
      fakeStarter({ "app/pom.xml": "<project/>", "app/src/main/java/com/example/app/App.java": "class App {}" }),
    );
    expect(files).toEqual(
      expect.arrayContaining([
        { path: "pom.xml", content: "<project/>" },
        { path: "src/main/java/com/example/app/App.java", content: "class App {}" },
      ]),
    );
  });

  it("skips paths that try to leave the project", async () => {
    const files = await loadSpringStarter("https://example.test/s.zip", fakeStarter({ "app/../../etc/passwd": "x", "app/ok.txt": "ok" }));
    expect(files.map((f) => f.path)).toEqual(["ok.txt"]);
  });
});
