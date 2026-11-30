# Security Policy / 安全政策

[English](#english) | [简体中文](#简体中文)

---

## English

### Supported Versions

Keiko is currently under active `0.x` development. Security fixes are applied to the latest minor release and the `main` branch.

| Version | Supported |
| --- | --- |
| Latest `0.2.x` / `main` | Yes |
| Older `0.x` releases | No |

### Security Scope

Because Keiko runs as a local Agent service with tool execution, file access, shell invocation, MCP integration, and extension hosts, we take the following security boundaries especially seriously:

- **Gateway Authentication & Secrets**: Gateway token enforcement, credential storage, secret redaction, and backup encryption.
- **Tool Policy & Approval Enforcement**: Bypassing `allow` / `ask` / `deny` policies, replaying unapproved side effects, or executing tools from malformed/uncommitted model streams.
- **Workspace & Path Isolation**: Path traversal (`PATH_ESCAPE`), symlink escapes, or accessing excluded host directories under `auto` access mode.
- **Extension Host & IPC Boundaries**: Unauthorized capability escalation, cross-extension data leaks, or sandbox/process lifecycle issues.

### Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub Issues or Discussions.**

Instead, please report them privately through one of the following channels:

1. **GitHub Private Vulnerability Reporting** (Preferred): Open a private security advisory under the repository's **Security → Advisories → Report a vulnerability** page.
2. **Email**: Send details to [javed.deng@gmail.com](mailto:javed.deng@gmail.com) with `[Keiko Security]` in the subject line.

Please include:

- Affected Keiko version or commit SHA
- Component and attack surface involved
- Minimal reproduction steps or proof of concept
- Potential impact and any suggested mitigation

### Response Timeline

- **Initial acknowledgment**: Within 3 business days
- **Triage & severity assessment**: Within 7 business days
- **Coordinated disclosure**: We will coordinate fix verification, advisory publication, and credit (if desired) with the reporter before public disclosure.

---

## 简体中文

### 支持的版本

Keiko 当前处于活跃的 `0.x` 演进阶段，安全修复仅覆盖最新次版本及 `main` 分支。

| 版本 | 是否提供安全修复 |
| --- | --- |
| 最新 `0.2.x` / `main` | 支持 |
| 更早的 `0.x` 版本 | 不支持 |

### 重点安全边界

Keiko 作为本地 Agent 控制系统，涉及文件读写、命令执行、MCP 外部工具与扩展宿主进程，我们尤其关注以下安全边界：

- **Gateway 认证与凭据保护**：Gateway Token 校验、凭据存储、秘密脱敏与备份加密。
- **工具策略与审批不变量**：绕过 `allow` / `ask` / `deny` 策略、重放未授权副作用，或未闭合模型流触发工具执行。
- **工作区与路径隔离**：路径越界（`PATH_ESCAPE`）、符号链接逃逸，或 `auto` 模式下访问宿主敏感排除目录。
- **扩展宿主与 IPC 边界**：越权调用宿主能力、跨扩展数据泄露或进程生命周期异常。

### 如何上报安全漏洞

**请勿通过公开的 GitHub Issue 或 Discussion 披露安全漏洞。**

请通过以下任一私密渠道联系我们：

1. **GitHub Private Vulnerability Reporting**（推荐）：在仓库页面进入 **Security → Advisories → Report a vulnerability** 提交私密安全通告。
2. **邮件上报**：发送详情至 [javed.deng@gmail.com](mailto:javed.deng@gmail.com)，邮件标题请注明 `[Keiko Security]`。

请在报告中尽量包含：

- 受影响的 Keiko 版本或 Commit SHA
- 涉及的模块与攻击面
- 最小复现步骤或 PoC
- 潜在影响评估及修复建议（如有）

### 响应预期

- **首次确认**：3 个工作日内回复收到
- **评估定级**：7 个工作日内给出复现与处理结论
- **协调披露**：在修复发布前，我们将与报告者同步验证、公告时间及致谢方式
