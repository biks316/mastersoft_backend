import { describe, expect, it, vi } from "vitest";
import type { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { createBedrockInvoker } from "./bedrock.js";

function fakeClient(response: unknown) {
  const send = vi.fn(async (_command: ConverseCommand) => response);
  return { client: { send } as unknown as BedrockRuntimeClient, send };
}

const request = {
  system: "sys",
  user: "usr",
  toolName: "emit_result",
  toolDescription: "Return the result",
  jsonSchema: { type: "object" },
};

describe("createBedrockInvoker", () => {
  it("forces the named tool and returns its input and token usage", async () => {
    const { client, send } = fakeClient({
      output: { message: { content: [{ toolUse: { toolUseId: "1", name: "emit_result", input: { a: 1 } } }] } },
      usage: { inputTokens: 12, outputTokens: 5 },
    });
    const invoke = createBedrockInvoker({ client, modelId: "test-model" });

    const result = await invoke(request);

    expect(result).toEqual({ toolInput: { a: 1 }, inputTokens: 12, outputTokens: 5 });
    const input = send.mock.calls[0]?.[0].input;
    expect(input?.modelId).toBe("test-model");
    expect(input?.toolConfig?.toolChoice).toEqual({ tool: { name: "emit_result" } });
    expect(input?.inferenceConfig?.temperature).toBe(0);
  });

  it("fails when the model returns no tool call", async () => {
    const { client } = fakeClient({ output: { message: { content: [{ text: "hi" }] } } });
    const invoke = createBedrockInvoker({ client, modelId: "test-model" });
    await expect(invoke(request)).rejects.toThrow("no tool call");
  });

  it("fails fast when no model id is configured", async () => {
    const { client } = fakeClient({});
    const previous = process.env["BEDROCK_MODEL_ID"];
    delete process.env["BEDROCK_MODEL_ID"];
    try {
      await expect(createBedrockInvoker({ client })(request)).rejects.toThrow("BEDROCK_MODEL_ID");
    } finally {
      if (previous !== undefined) process.env["BEDROCK_MODEL_ID"] = previous;
    }
  });
});
