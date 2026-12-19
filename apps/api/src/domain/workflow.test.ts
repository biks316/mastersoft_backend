import { describe, expect, it } from "vitest";
import { ApprovalError, assertProdApproval, nextStep, type Approval } from "./workflow";

const userApproval: Approval = {
  actor: { kind: "user", userId: "u_1" },
  approvedAt: "2026-12-19T10:00:00.000Z",
  deploymentId: "d_1",
};

describe("nextStep", () => {
  it("walks the five steps in order and stops at observe", () => {
    expect(nextStep("discover")).toBe("design");
    expect(nextStep("design")).toBe("generate");
    expect(nextStep("generate")).toBe("deploy");
    expect(nextStep("deploy")).toBe("observe");
    expect(nextStep("observe")).toBeNull();
  });

  it("throws on a step it does not know", () => {
    expect(() => nextStep("ship" as never)).toThrow("Unknown project step");
  });
});

describe("assertProdApproval", () => {
  it("passes for a human approval on the same deployment", () => {
    expect(() => assertProdApproval(userApproval, "d_1")).not.toThrow();
  });

  it("rejects a missing approval", () => {
    expect(() => assertProdApproval(undefined, "d_1")).toThrow(ApprovalError);
  });

  it("rejects an approval made by the AI agent", () => {
    const agent: Approval = { ...userApproval, actor: { kind: "agent", agentRunId: "run_1" } };
    expect(() => assertProdApproval(agent, "d_1")).toThrow("cannot approve");
  });

  it("rejects an approval reused for a different deployment", () => {
    expect(() => assertProdApproval(userApproval, "d_2")).toThrow("does not cover this deployment");
  });
});
