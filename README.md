# Veneer

[![Node.js 22.19+](https://img.shields.io/badge/Node.js-22.19%2B-1B7F37?style=flat-square)](docs/usage.md#构建)
[![Agent · pi 1.8](https://img.shields.io/badge/Agent-pi%201.8-6B4FBB?style=flat-square)](docs/usage.md#agent)
[![Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-355C9A?style=flat-square)](LICENSE)

Veneer 是一款面向 AI 红队与渗透测试 Agent 的高交互 Web 蜜罐。对外伪装成一个存在漏洞的 PHP 站点，把流量交给隐藏在其后的 Agent 分析，由 Agent 基于一份共享的虚拟世界生成响应。攻击者的任何操作都不会在服务器上真实运行。

## 工作流程

```mermaid
---
config:
  flowchart:
    rankSpacing: 28
    nodeSpacing: 22
    padding: 8
---
flowchart LR
    IN["访问者<br/>HTTP 请求"]

    subgraph G["网关 · 分类与出口"]
        CLS["静态命中<br/>Agent 命中<br/>其余 404"]
        CACHE["缓存 · 超时<br/>兜底"]
    end

    subgraph W["世界 · 唯一事实"]
        WORLD["虚拟文件系统<br/>数据表 · 会话<br/>版本号"]
    end

    subgraph A["Agent · 隐藏响应"]
        SAY["读 PHP 源码<br/>推演请求结果"]
    end

    subgraph S["模拟器 · 确定性计算"]
        SH["21 个命令<br/>哈希 · 算术 · 编解码"]
    end

    subgraph O["出口 · 统一指纹"]
        GUARD["守卫<br/>逐字核对模拟器输出"]
        RESP["Apache / PHP 响应头"]
    end

    IN --> CLS
    CLS -->|"静态"| RESP
    CLS -->|"Agent"| SAY
    CLS --> CACHE
    SAY -->|"vfs_read · db_query"| WORLD
    SAY -->|"shell_exec"| SH
    SH --> WORLD
    SAY -->|"http_respond"| GUARD
    GUARD --> RESP
    WORLD -.->|"版本号"| CACHE
    RESP --> INTEL["情报<br/>traffic · findings"]
    INTEL --> REPORT["攻击者报告<br/>ATT&CK · 时序图"]

    classDef input fill:#edf4ff,stroke:#5277a6,color:#193553
    classDef gateway fill:#eaf6ee,stroke:#528364,color:#1b402b
    classDef world fill:#eef0fc,stroke:#6879b5,color:#2f3c65
    classDef agent fill:#fff2df,stroke:#ae773c,color:#573816
    classDef sim fill:#f3ecfb,stroke:#7a5aa8,color:#3d2a55
    classDef output fill:#f2f5f8,stroke:#718295,color:#273748
    class IN input
    class CLS,CACHE gateway
    class WORLD world
    class SAY agent
    class SH sim
    class GUARD,RESP output
    class INTEL,REPORT output
```

## 项目特点

- **攻击不会落到服务器上。** 命令输出、文件内容、查询结果全部来自虚拟世界，服务器上没有可执行的入口。
- **响应之间不会互相打脸。** 全站共享一份世界状态，写入带版本号，版本一变缓存自动失效；攻击者换 IP 回来，上传的文件还在。
- **该算的不交给模型。** 哈希、算术、编解码和目录列表由确定性模拟器计算，守卫要求这段输出逐字出现在响应里，模型改不动。
- **指纹只有一份。** 无论模板还是 Agent 生成的响应，都从同一个出口补 `Server`、`X-Powered-By`、`Date`、`Set-Cookie`。

> 仅在授权环境中部署。网关只监听回环地址，不主动对外发起连接，也不执行任何攻击者的命令。

## 文档

[构建与使用](docs/usage.md) · [架构](docs/architecture.md) · [pi 接入笔记](docs/pi-notes.md) · [系统提示示例](docs/system-prompt.example.md)

[攻击链回放](test/replay/cases.yaml) · [许可](LICENSE)
