import { resolve } from "node:path";
import { InMemoryCredentialStore } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

export interface HoneypotSessionHandle {
  prompt(text: string): Promise<void>;
  abort(): Promise<void>;
  activeToolNames(): string[];
  dispose(): void;
}

const systemPrompt = "Handle each message using only the tools supplied for this session.";

export async function createHoneypotSession(opts: {
  extension: (pi: ExtensionAPI) => void;
  workDir: string;
}): Promise<HoneypotSessionHandle> {
  const cwd = resolve(opts.workDir);
  const baseUrl = process.env.DEEPSEEK_BASE_URL?.trim() || "https://api.deepseek.com";
  const modelId = process.env.DEEPSEEK_MODEL?.trim() || "deepseek-flash";
  const settingsManager = SettingsManager.inMemory(
    { cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } } },
    { projectTrusted: false },
  );
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    extensionFactories: [(pi) => {
      // A forced prompt omits the working-directory block added by pi's prompt builder.
      pi.on("before_agent_start", () => ({ systemPrompt }));
      return opts.extension(pi);
    }],
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "",
    systemPromptOverride: () => systemPrompt,
    appendSystemPrompt: [],
  });
  await resourceLoader.reload();
  const { errors, extensions } = resourceLoader.getExtensions();
  if (errors.length > 0 || extensions.length !== 1) {
    throw new Error(`Could not load the inline extension. ${errors.map(({ error }) => error).join(" ")}`.trim());
  }
  const tools = [...extensions[0].tools.keys()];
  if (tools.some((name) => name.includes("*") || /^[+-]/.test(name))) {
    throw new Error("Inline tool names must be exact pi allowlist entries.");
  }

  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const catalogModel = modelRuntime.getModel("deepseek", modelId);
  modelRuntime.registerProvider("deepseek", {
    baseUrl,
    apiKey: "$DEEPSEEK_API_KEY",
    api: "openai-completions",
    models: [catalogModel ? { ...catalogModel, baseUrl, maxTokens: Math.min(catalogModel.maxTokens, 4096) } : {
      id: modelId,
      name: modelId,
      reasoning: true,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 64_000,
      maxTokens: 4096,
      compat: { thinkingFormat: "deepseek" },
    }],
  });
  const model = modelRuntime.getModel("deepseek", modelId);
  if (!model) {
    throw new Error("Could not select the configured DeepSeek model.");
  }

  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    modelRuntime,
    model,
    thinkingLevel: "off",
    noTools: "builtin",
    tools,
    resourceLoader,
    settingsManager,
    sessionManager: SessionManager.inMemory(cwd),
  });
  try {
    await session.bindExtensions({});
  } catch (error) {
    session.dispose();
    throw error;
  }

  return {
    async prompt(text) {
      if (!process.env.DEEPSEEK_API_KEY?.trim()) {
        throw new Error("Set DEEPSEEK_API_KEY before sending a prompt.");
      }
      await session.prompt(text, { expandPromptTemplates: false });
    },
    abort: () => session.abort(),
    activeToolNames: () => session.getActiveToolNames(),
    dispose: () => session.dispose(),
  };
}
