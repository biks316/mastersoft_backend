import {
  BedrockRuntimeClient,
  ConverseCommand,
  type ConverseCommandInput,
} from "@aws-sdk/client-bedrock-runtime";
import type { ModelInvoker } from "./llm-service.js";

// The SDK's document type for tool schemas, taken from its own input type.
type ToolInputJson = NonNullable<
  NonNullable<NonNullable<ConverseCommandInput["toolConfig"]>["tools"]>[number] extends infer T
    ? T extends { toolSpec?: { inputSchema?: infer I } }
      ? I extends { json?: infer J }
        ? J
        : never
      : never
    : never
>;

export interface BedrockInvokerOptions {
  client?: BedrockRuntimeClient;
  /** Defaults to the BEDROCK_MODEL_ID env var that the stack sets on the container. */
  modelId?: string;
  maxTokens?: number;
}

/** Bedrock Converse adapter. The schema goes in as a tool, and the tool choice forces a call to it. */
export function createBedrockInvoker(options: BedrockInvokerOptions = {}): ModelInvoker {
  const client = options.client ?? new BedrockRuntimeClient({});
  const maxTokens = options.maxTokens ?? 4096;

  return async (request) => {
    const modelId = options.modelId ?? process.env["BEDROCK_MODEL_ID"];
    if (!modelId) {
      throw new Error("BEDROCK_MODEL_ID is not set");
    }

    const response = await client.send(
      new ConverseCommand({
        modelId,
        system: [{ text: request.system }],
        messages: [{ role: "user", content: [{ text: request.user }] }],
        inferenceConfig: { maxTokens: request.maxTokens ?? maxTokens, temperature: 0 },
        toolConfig: {
          tools: [
            {
              toolSpec: {
                name: request.toolName,
                description: request.toolDescription,
                inputSchema: { json: request.jsonSchema as unknown as ToolInputJson },
              },
            },
          ],
          toolChoice: { tool: { name: request.toolName } },
        },
      }),
    );

    const toolUse = response.output?.message?.content?.find(
      (block) => block.toolUse !== undefined,
    )?.toolUse;
    if (!toolUse) {
      throw new Error("model returned no tool call");
    }

    return {
      toolInput: toolUse.input,
      inputTokens: response.usage?.inputTokens ?? 0,
      outputTokens: response.usage?.outputTokens ?? 0,
    };
  };
}
