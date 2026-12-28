import { describe, expect, it } from "vitest";
import type { DesignRecord, DesignVersion } from "@architect/shared";
import { createDynamoProjectStore } from "./aws.js";
import { createMemoryProjectStore } from "./memory.js";
import { DesignConflictError, type ProjectStore } from "./types.js";

// A tiny stand-in for DynamoDB's document client. It understands the three commands the store sends
// and the two condition forms the design code uses, so the DynamoDB path runs its real logic.
function fakeDocClient() {
  const items = new Map<string, Record<string, unknown>>();
  const key = (pk: unknown, sk: unknown) => `${String(pk)}|${String(sk)}`;
  return {
    items,
    async send(command: { constructor: { name: string }; input: Record<string, any> }) {
      const input = command.input;
      switch (command.constructor.name) {
        case "PutCommand": {
          const item = input["Item"] as Record<string, unknown>;
          const existing = items.get(key(item["pk"], item["sk"]));
          const condition = input["ConditionExpression"] as string | undefined;
          if (condition === "attribute_not_exists(sk)" && existing) {
            throw Object.assign(new Error("exists"), { name: "ConditionalCheckFailedException" });
          }
          if (condition === "rev = :expected" && existing?.["rev"] !== input["ExpressionAttributeValues"][":expected"]) {
            throw Object.assign(new Error("stale"), { name: "ConditionalCheckFailedException" });
          }
          items.set(key(item["pk"], item["sk"]), item);
          return {};
        }
        case "GetCommand": {
          return { Item: items.get(key(input["Key"]["pk"], input["Key"]["sk"])) };
        }
        case "QueryCommand": {
          const prefix = input["ExpressionAttributeValues"][":prefix"] as string;
          const pk = input["ExpressionAttributeValues"][":pk"] as string;
          const matched = [...items.values()].filter((i) => i["pk"] === pk && String(i["sk"]).startsWith(prefix));
          return { Items: matched.sort((a, b) => String(a["sk"]).localeCompare(String(b["sk"]))) };
        }
        default:
          throw new Error(`unexpected command ${command.constructor.name}`);
      }
    },
  };
}

const version = (n: number, source: DesignVersion["source"] = "rules"): DesignVersion => ({
  version: n,
  status: "draft",
  source,
  basedOn: n > 1 ? n - 1 : null,
  createdAt: "2026-01-01T00:00:00.000Z",
  content: { components: [{ id: "api", name: "API", type: "api" }], connections: [], decisions: [] },
});

const record = (rev: number, currentVersion = 1): DesignRecord => ({
  projectId: "p1",
  status: "draft",
  currentVersion,
  draftConfidence: 0.7,
  draftQuestions: [],
  pendingProposal: null,
  rev,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});

const stores: Array<[string, () => ProjectStore]> = [
  ["memory", createMemoryProjectStore],
  ["dynamodb (fake client)", () => createDynamoProjectStore("table", fakeDocClient() as never)],
];

describe.each(stores)("design storage: %s", (_name, make) => {
  it("creates a design only once, and a stale write is refused", async () => {
    const store = make();
    await store.putDesign("team-a", record(1), 0);
    await expect(store.putDesign("team-a", record(1), 0)).rejects.toBeInstanceOf(DesignConflictError);
    await expect(store.putDesign("team-a", record(3), 2)).rejects.toBeInstanceOf(DesignConflictError);
    await store.putDesign("team-a", record(2), 1);
    expect((await store.getDesign("team-a", "p1"))?.rev).toBe(2);
  });

  it("never overwrites a version", async () => {
    const store = make();
    await store.putDesignVersion("team-a", "p1", version(1));
    await expect(store.putDesignVersion("team-a", "p1", version(1, "patch"))).rejects.toBeInstanceOf(DesignConflictError);
    expect((await store.getDesignVersion("team-a", "p1", 1))?.source).toBe("rules");
  });

  it("lists versions oldest first, and only the project's own", async () => {
    const store = make();
    await store.putDesignVersion("team-a", "p1", version(2, "patch"));
    await store.putDesignVersion("team-a", "p1", version(1));
    await store.putDesignVersion("team-a", "p2", version(1));
    expect((await store.listDesignVersions("team-a", "p1")).map((v) => v.version)).toEqual([1, 2]);
  });

  it("keeps teams apart", async () => {
    const store = make();
    await store.putDesign("team-a", record(1), 0);
    expect(await store.getDesign("team-b", "p1")).toBeNull();
    await store.putDesignVersion("team-a", "p1", version(1));
    expect(await store.getDesignVersion("team-b", "p1", 1)).toBeNull();
  });

  it("refuses an id that would break the storage key", async () => {
    const store = make();
    await expect(store.putDesignVersion("team-a", "a#b", version(1))).rejects.toThrow(/invalid id/);
  });
});
