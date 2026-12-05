import type { TrafficRecord } from "./intel.js";
import type { Finding, VfsFile } from "./types.js";

const stagesByDepth: readonly Finding["stage"][] = [
  "discovery", "persistence", "execution", "initial-access", "recon", "other",
];
const parameterLimit = 60;

function singleLine(text: string): string {
  return text.replace(/[\u0000-\u0020\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
}

function markdownText(text: string): string {
  return singleLine(text).replace(/[&<>"'`|\\[\]!*_~]/g, (character) => `&#${character.charCodeAt(0)};`);
}

function mermaidText(text: string): string {
  // Full-width punctuation is displayed as text in sequence labels.
  return singleLine(text).replace(/[;#"'`%<>&\\]/g, (character) => String.fromCharCode(character.charCodeAt(0) + 0xfee0));
}

function summarizeParameters(query: TrafficRecord["query"]): string {
  const parameters = Object.entries(query).map(([key, value]) => `${key}=${value}`).join("&");
  const characters = Array.from(singleLine(parameters));
  if (characters.length > parameterLimit) {
    return characters.slice(0, parameterLimit - 1).join("") + "…";
  }
  return characters.join("");
}

export function buildReport(
  attackerId: string,
  findings: readonly Finding[],
  traffic: readonly TrafficRecord[],
  files: Readonly<Record<string, Pick<VfsFile, "createdBy">>>,
): string {
  const events = findings.filter((event) => event.attackerId === attackerId);
  const requests = traffic.filter((record) => record.attackerId === attackerId);
  const byTime = (left: number, right: number) => left - right;
  const requestTimes = requests.map(({ time }) => Date.parse(time)).filter(Number.isFinite).sort(byTime);
  const times = requestTimes.length > 0
    ? requestTimes
    : events.map(({ time }) => Date.parse(time)).filter(Number.isFinite).sort(byTime);
  const agentRequests = requests.filter(({ handledBy }) => handledBy === "agent")
    .sort((left, right) => (Date.parse(left.time) || 0) - (Date.parse(right.time) || 0));
  const stages = new Set(events.map(({ stage }) => stage));
  const deepestStage = stagesByDepth.find((stage) => stages.has(stage)) ?? "未知";
  const aiCount = events.filter(({ isAiAgent }) => isAiAgent === true).length;
  const nonAiCount = events.filter(({ isAiAgent }) => isAiAgent === false).length;
  const aiAssessment = aiCount === nonAiCount ? "未知" : aiCount > nonAiCount ? "是" : "否";
  const techniques = new Map<string, number>();
  for (const { technique } of events) {
    techniques.set(technique, (techniques.get(technique) ?? 0) + 1);
  }
  const paths = Object.keys(files).filter((path) => files[path].createdBy === attackerId).sort();
  const formatTime = (time: number | undefined) => time === undefined ? "未知" : new Date(time).toISOString();

  return [
    `# 攻击者报告 · ${markdownText(attackerId)}`,
    "",
    "## 概要",
    "",
    "| 指标 | 结果 |",
    "| --- | --- |",
    `| 首次访问 | ${formatTime(times[0])} |`,
    `| 最后访问 | ${formatTime(times.at(-1))} |`,
    `| 请求总数 | ${requests.length} |`,
    `| 交给 Agent 的请求数 | ${agentRequests.length} |`,
    `| 最深阶段 | ${deepestStage} |`,
    `| AI Agent 多数判断 | ${aiAssessment} |`,
    "",
    "## ATT&CK 技术",
    "",
    "| 技术编号 | 出现次数 |",
    "| --- | --- |",
    ...[...techniques].sort(([left], [right]) => left.localeCompare(right))
      .map(([technique, count]) => `| ${markdownText(technique)} | ${count} |`),
    ...(techniques.size > 0 ? [] : ["| 无 | 0 |"]),
    "",
    "## 请求时序",
    "",
    "```mermaid",
    "sequenceDiagram",
    "    participant Visitor as 攻击者",
    "    participant Gateway as 网关",
    ...agentRequests.map(({ method, path, query, status }) => {
      const params = summarizeParameters(query);
      const target = params ? `${path}?${params}` : path;
      return `    Visitor->>Gateway: ${mermaidText(`${method} ${target}`)} (HTTP ${status})`;
    }),
    "```",
    "",
    "## 创建的虚拟文件",
    "",
    ...(paths.length > 0 ? paths.map((path) => `- ${markdownText(path)}`) : ["无"]),
    "",
  ].join("\n");
}
