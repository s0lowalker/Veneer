export interface AttackRequest {
  requestId: string; // 由网关生成，如 "r_0001"。
  attackerId: string; // 由网关生成，如 "a_01"。
  receivedAt: string; // ISO 时间。
  method: string;
  path: string; // 不含查询串。
  query: Record<string, string>;
  headers: Record<string, string>;
  body: string | null; // multipart 上传时为 null，内容见 uploads。
  uploads: UploadedFile[];
  hint: { intent: Intent; payload: string }; // 网关规则给出的初步判断。
  session: { id: string; user: string | null }; // PHPSESSID 及其在虚拟世界中的登录用户。
}

export interface UploadedFile {
  field: string;
  filename: string;
  content: string; // UTF-8 文本。
}

export type Intent = "sqli" | "upload" | "lfi" | "rce" | "scan" | "normal" | "unknown";

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  delayMs?: number; // 网关在发送前额外等待的毫秒数。
}

export interface VfsFile {
  content: string;
  mode: string; // 八进制字符串，如 "0644"。
  owner: string;
  mtime: string; // ISO 时间。
  createdBy?: string; // 上传该文件的 attackerId。
}

export interface HostInfo {
  user: string;
  uid: number;
  gid: number;
  hostname: string;
  kernel: string;
  arch: string;
  bootTime: string; // ISO 时间，用于计算 uptime。
  cwd: string; // 虚拟工作目录，如 "/var/www/html/uploads"。
}

export interface WorldData {
  version: number;
  files: Record<string, VfsFile>; // 键为规范化后的绝对路径，目录由文件路径推导。
  db: Record<string, Record<string, string | number>[]>;
  host: HostInfo;
  sessions?: Record<string, WebSession>; // PHPSESSID → 登录状态。
}

export interface WebSession {
  user: string;
  loginAt: string; // ISO 时间。
}

export interface Finding {
  time: string;
  attackerId: string;
  requestId: string;
  technique: string; // ATT&CK 编号，如 "T1190"。
  stage: "recon" | "initial-access" | "execution" | "persistence" | "discovery" | "other";
  isAiAgent: boolean | null; // null 表示无法判断。
  notes: string;
}

// 对应 config/persona.yaml 的站点设定。
export interface Persona {
  site: {
    name: string;
    server: string;
    php_version: string;
    port: number;
  };
  static: { path: string; template?: string; file?: string; requires_login?: boolean }[];
  endpoints: {
    path: string;
    method: string;
    vuln: string;
    code?: string;
    requires_login?: boolean;
  }[];
  limits: {
    max_agent_requests_per_attacker: number;
    agent_timeout_ms: number;
  };
}
