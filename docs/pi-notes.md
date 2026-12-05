# P5 · pi 1.8.0 接入验证

## SDK 接口

| 项目 | pi 1.8.0 接口与用法 |
| --- | --- |
| 创建会话 | `await createAgentSession(options)` 返回 `{ session, extensionsResult, modelFallbackMessage? }`。随后调用 `await session.bindExtensions({})` 触发 `session_start`。 |
| 内存会话 | `SessionManager.inMemory(cwd)` 保存当前进程中的会话历史。`SettingsManager.inMemory()` 和 `InMemoryCredentialStore` 分别提供内存配置和凭据存储。 |
| 内置工具 | `noTools` 接受 `"builtin"` 或 `"all"`。`"builtin"` 关闭内置工具的默认启用，`"all"` 默认清空工具。Veneer 同时传入 `tools`，使用工厂注册的工具名称作为允许列表。`session.getActiveToolNames()` 返回启用的名称。 |
| 资源加载 | `DefaultResourceLoader` 支持 `extensionFactories`、`noExtensions`、`noSkills`、`noPromptTemplates`、`noThemes` 和 `noContextFiles`。`await loader.reload()` 后只使用传入的内联扩展。项目使用内存配置，关闭项目配置加载，并显式设置系统提示和追加提示。SDK 默认没有 MCP 扩展，Veneer 的加载器也没有注册它。 |
| DeepSeek | `models.json`、`pi.registerProvider(name, config)` 和 `ModelRuntime.registerProvider(name, config)` 都可配置兼容端点。Veneer 用后者注册 `openai-completions`，从 `DEEPSEEK_API_KEY` 取密钥，默认端点和模型为 `https://api.deepseek.com` 和 `deepseek-flash`。已收录的模型沿用 pi 模型目录中的兼容选项，其中包括 Flash 模型对会话中途更新系统提示的支持。`thinkingLevel: "off"` 让请求发送 `thinking: { type: "disabled" }`。 |
| 发送消息 | `session.prompt(text, { expandPromptTemplates: false })` 将输入作为普通消息提交。该选项关闭斜杠命令与模板展开。 |
| 等待结束 | `session.subscribe()` 和 `pi.on()` 均可监听 `agent_settled`。`prompt()` 等待本轮完成和事件派发，会话封装直接等待该 Promise。 |
| 中止与释放 | `await session.abort()` 中止当前运行并等待空闲。`session.dispose()` 释放会话及其事件订阅。 |
| 扩展工厂 | `ExtensionFactory` 的签名是 `(pi: ExtensionAPI) => void \| Promise<void>`。Veneer 对外保留 P5 约定的同步工厂签名。 |

pi 的提示构建器默认加入 `<cwd>` 块。Veneer 先在 `before_agent_start` 返回固定的提示，调用方的同名钩子仍可在之后替换提示。

pi-ai 1.8.0 的部分声明文件仍缺少 NodeNext 要求的 JSON 导入属性。项目启用 `skipLibCheck` 跳过依赖声明文件的检查，项目源代码按 `strict` 检查。

源码依据见已安装包的 [SDK 文档](../node_modules/@earendil-works/pi-coding-agent/docs/sdk.md)、[扩展文档](../node_modules/@earendil-works/pi-coding-agent/docs/extensions.md)、[模型文档](../node_modules/@earendil-works/pi-coding-agent/docs/models.md)、[自定义供应商文档](../node_modules/@earendil-works/pi-coding-agent/docs/custom-provider.md) 和 [SDK 类型](../node_modules/@earendil-works/pi-coding-agent/dist/core/sdk.d.ts)。

## 验收

自动化测试使用本机回环地址上的 OpenAI 兼容响应。测试验证了发送给模型端点的工具只有 `ping`，系统提示排除了工作目录和本地提示文件内容，模型端点收到工具结果，`prompt()` 在 `agent_settled` 之后返回。

使用本机模拟端点运行探测脚本时，单次调用通过，三次连续调用的 10 轮均通过。

真实 DeepSeek 验证从进程环境读取 `DEEPSEEK_API_KEY`。本次实测将 pi 已保存的 DeepSeek 凭据临时传给探测进程。运行 `npx tsx spike/ping.ts` 会先打印单次探测的工具列表和系统提示，再进行 10 次独立试验。每次试验要求模型连续调用 `ping` 三次，后一调用必须携带前一调用返回的随机令牌。

| DeepSeek 官方端点 · `deepseek-flash` | 结果 |
| --- | --- |
| 单次 `ping` | 通过，1,086 ms |
| 三次连续工具调用 | 10/10 轮通过，成功率 100% |
| 平均耗时 | 1,856.7 ms/轮 |
| 每轮耗时（ms） | 1,730、2,006、1,918、1,667、1,805、1,720、2,224、1,635、1,988、1,874 |

## P7 插件钩子验证

`context` 在每次模型请求前接收会话消息。插件在最后一条用户消息前加入虚拟世界版本和最近 10 次写入，并将最近 3 条以外的请求消息裁剪为 `method`、`path` 和 `hint`。写入记录由共享的 `World` 实例按成功写入的顺序保存在内存中，世界重置或进程重启后重新累计。

`tool_call` 对白名单外的调用返回 `{ block: true, terminate: true }`。pi 会在进入钩子前拒绝未注册的工具。已注册的工具触发钩子时，`terminate` 只有在整个调用批次的结果都要求终止时才会结束该轮。测试直接调用已注册的钩子，核对了允许和拦截两种返回值。

`spike/agent.ts` 使用 DeepSeek 官方端点的 `deepseek-flash` 处理算术请求，调用顺序为 `vfs_read → shell_exec → http_respond → record_finding`。收到一次 HTTP 200 响应，正文为 `4826665561\n`，并在临时情报日志中写入了该请求的记录。示例角色的完整提示可用 `npx tsx spike/agent.ts --print-system-prompt` 生成。[系统提示示例](./system-prompt.example.md)
