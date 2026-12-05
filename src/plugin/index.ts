import type { ContextEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AttackRequest, Persona } from "../types.js";
import { buildSystemPrompt, promptJson, requestEnd, requestStart } from "./prompts.js";
import { createTools, TOOL_NAMES } from "./tools.js";
import type { ToolDeps } from "./tools.js";

type Message = ContextEvent["messages"][number];
type UserMessage = Extract<Message, { role: "user" }>;

function requestText({ content }: UserMessage): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (content.length === 1 && content[0].type === "text") {
    return content[0].text;
  }
}

function summarizeRequest(text: string): string {
  try {
    const { method, path, hint } = JSON.parse(text.slice(requestStart.length, -requestEnd.length)) as
      Pick<AttackRequest, "method" | "path" | "hint">;
    const summary = { method, path, hint: { intent: hint.intent, payload: hint.payload } };
    return `${requestStart}${promptJson(summary)}${requestEnd}`;
  } catch {
    return text;
  }
}

function projectContext(messages: Message[], world: ToolDeps["world"]): Message[] {
  const projected = [...messages];
  let lastUser = -1;
  let requestCount = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== "user") {
      continue;
    }
    if (lastUser === -1) {
      lastUser = index;
    }
    const text = requestText(message);
    if (text?.startsWith(requestStart) && text.endsWith(requestEnd) && ++requestCount > 3) {
      projected[index] = { ...message, content: [{ type: "text", text: summarizeRequest(text) }] };
    }
  }

  if (lastUser >= 0) {
    const snapshot = { version: world.version, recentWrites: world.recentWrites() };
    projected.splice(lastUser, 0, {
      role: "user",
      timestamp: messages[lastUser].timestamp,
      content: [{ type: "text", text: `<world>\n${promptJson(snapshot)}\n</world>` }],
    });
  }
  return projected;
}

export function createHoneypotExtension(
  deps: ToolDeps & { persona: Persona },
  options: { tools?: readonly string[]; systemPrompt?: string } = {},
): (pi: ExtensionAPI) => void {
  return (pi) => {
    const allowedNames = options.tools ?? TOOL_NAMES;
    for (const tool of createTools(deps).filter(({ name }) => allowedNames.includes(name))) {
      pi.registerTool({
        name: tool.name,
        label: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        executionMode: "sequential",
        execute: async (_toolCallId, params) => {
          try {
            const result = await tool.execute(params);
            return { content: [{ type: "text", text: result.text }], details: {}, isError: result.isError };
          } catch {
            return { content: [{ type: "text", text: "Tool execution failed." }], details: {}, isError: true };
          }
        },
      });
    }

    pi.on("before_agent_start", () => ({ systemPrompt: options.systemPrompt ?? buildSystemPrompt(deps.persona) }));
    pi.on("context", ({ messages }) => ({ messages: projectContext(messages, deps.world) }));
    pi.on("tool_call", ({ toolName }) => {
      if (!allowedNames.includes(toolName)) {
        return { block: true, terminate: true };
      }
    });
  };
}
