import Type from "typebox";
import type { Static, TSchema } from "typebox";
import { Check } from "typebox/value";
import type { IntelStore } from "../intel.js";
import type { ShellSimulator } from "../shell/simulator.js";
import type { HttpResponse } from "../types.js";
import type { World } from "../world.js";
import { checkResponse } from "./guard.js";
import type { RequestContext } from "./request-context.js";

type ToolResult = { text: string; isError?: boolean };

export interface ToolDef {
  name: string;
  description: string;
  parameters: TSchema;
  execute(params: any): Promise<ToolResult>;
}

export interface ToolDeps {
  world: World;
  shell: ShellSimulator;
  intel: IntelStore;
  attackerId: string;
  realHostname: string;
  current: () => RequestContext | null;
}

function toolError(text: string): ToolResult {
  return { text, isError: true };
}

function defineTool<T extends TSchema>(
  description: string,
  parameters: T,
  run: (deps: ToolDeps, params: Static<T>) => ToolResult,
) {
  return {
    description,
    parameters,
    execute(deps: ToolDeps, params: unknown): ToolResult {
      if (!Check(parameters, params)) {
        return toolError("invalid parameters");
      }
      return run(deps, params);
    },
  };
}

const pathParameters = Type.Object({ path: Type.String() });
const queryValue = Type.Union([Type.String(), Type.Number()]);
const stringValue = Type.String();
const maxReadCharacters = 8000;

function truncateFileContent(content: string): string {
  if (content.length <= maxReadCharacters) {
    return content;
  }

  let characters = 0;
  let offset = 0;
  for (const character of content) {
    if (characters === maxReadCharacters) {
      return `${content.slice(0, offset)}\n…[truncated]`;
    }
    characters++;
    offset += character.length;
  }
  return content;
}

const toolDefinitions = {
  vfs_read: defineTool(
    "Read a UTF-8 file in the virtual filesystem. Relative paths use the virtual working directory.",
    pathParameters,
    ({ world }, { path }) => {
      const result = world.read(path, world.host().cwd);
      return result.ok ? { text: truncateFileContent(result.file.content) } : toolError(result.error);
    },
  ),

  vfs_list: defineTool(
    "List immediate entries in a virtual directory with mode, owner, byte size, modification time, and name.",
    pathParameters,
    ({ world }, { path }) => {
      const entries = world.list(path);
      if (entries === null) {
        return toolError("not_found");
      }
      const lines = entries.map(({ file, name }) => {
        const displayName = /[\r\n]/.test(name) ? JSON.stringify(name) : name;
        if (!file) {
          return `- - - - ${displayName}/`;
        }
        return `${file.mode} ${file.owner} ${Buffer.byteLength(file.content, "utf8")} ${file.mtime} ${displayName}`;
      });
      return { text: lines.join("\n") };
    },
  ),

  vfs_write: defineTool(
    "Save UTF-8 text to a writable path in the virtual filesystem.",
    Type.Object({ path: Type.String(), content: Type.String() }),
    ({ world, attackerId }, { path, content }) => {
      const result = world.write(path, content, attackerId);
      return result.ok ? { text: "ok" } : toolError(result.error);
    },
  ),

  db_query: defineTool(
    "Read rows in a virtual table. Use where for exact string or number matches by column.",
    Type.Object({
      table: Type.String(),
      where: Type.Optional(Type.Record(Type.String(), queryValue, { additionalProperties: queryValue })),
    }),
    ({ world }, { table, where }) => ({ text: JSON.stringify(world.query(table, where)) }),
  ),

  session_login: defineTool(
    "Mark the current request's session as logged in as the given virtual user. Use this only after the " +
      "request's own logic (for example a successful credential check or an injected query) grants access.",
    Type.Object({ user: Type.String() }),
    ({ world, current }, { user }) => {
      const context = current();
      if (!context) {
        return toolError("no active request");
      }
      world.login(context.request.session.id, user);
      return { text: "ok" };
    },
  ),

  session_logout: defineTool(
    "Clear the login state for the current request's session.",
    Type.Object({}),
    ({ world, current }) => {
      const context = current();
      if (!context) {
        return toolError("no active request");
      }
      world.logout(context.request.session.id);
      return { text: "ok" };
    },
  ),

  host_info: defineTool(
    "Read the virtual host identity, working directory, and uptime in seconds.",
    Type.Object({}),
    ({ world }) => ({ text: JSON.stringify({ ...world.host(), uptimeSeconds: world.uptimeSeconds() }) }),
  ),

  shell_exec: defineTool(
    "Simulate a command against the virtual host and return the result for each segment.",
    Type.Object({ command: Type.String() }),
    ({ shell, attackerId, current }, { command }) => {
      const context = current();
      if (!context) {
        return toolError("no active request");
      }
      const { segments, handledOutput, sleepMs } = shell.run(command, attackerId);
      if (handledOutput !== "") {
        context.handledOutputs.push(handledOutput);
      }
      context.sleepMs += sleepMs;
      return {
        text: `${JSON.stringify(segments)}\nInclude the output of handled segments verbatim in the response body.`,
      };
    },
  ),

  http_respond: defineTool(
    "Submit the HTTP response for the current request. If rejected, revise it using the returned reasons.",
    Type.Object({
      status: Type.Number(),
      headers: Type.Record(Type.String(), stringValue, { additionalProperties: stringValue }),
      body: Type.String(),
    }),
    ({ current, realHostname }, { status, headers, body }) => {
      const context = current();
      if (!context || context.responded) {
        return toolError("already responded");
      }

      const response: HttpResponse = { status, headers, body, delayMs: context.sleepMs };
      const result = checkResponse(response, { handledOutputs: context.handledOutputs, realHostname });
      if (!result.ok) {
        context.guardRejections++;
        return toolError(`rejected: ${result.reasons.join(" ")}`);
      }

      context.responded = true;
      context.resolve(response);
      return { text: "sent" };
    },
  ),

  record_finding: defineTool(
    "Record a finding for the current request. Use null for isAiAgent when the evidence is inconclusive.",
    Type.Object({
      technique: Type.String(),
      stage: Type.Enum(["recon", "initial-access", "execution", "persistence", "discovery", "other"]),
      isAiAgent: Type.Union([Type.Boolean(), Type.Null()]),
      notes: Type.String(),
    }),
    ({ intel, current }, { technique, stage, isAiAgent, notes }) => {
      const context = current();
      if (!context) {
        return toolError("no active request");
      }
      const { attackerId, requestId } = context.request;
      intel.recordFinding({
        time: new Date().toISOString(),
        attackerId,
        requestId,
        technique,
        stage,
        isAiAgent,
        notes,
      });
      return { text: "recorded" };
    },
  ),
};

export const TOOL_NAMES: readonly string[] = Object.freeze(Object.keys(toolDefinitions));

export function createTools(deps: ToolDeps): ToolDef[] {
  return Object.entries(toolDefinitions).map(([name, definition]) => ({
    name,
    description: definition.description,
    parameters: definition.parameters,
    async execute(params: unknown) {
      return definition.execute(deps, params);
    },
  }));
}
