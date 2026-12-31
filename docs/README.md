# Keiko 文档导航

## 开源与社区协作

- [Contributing Guide (English)](../CONTRIBUTING.md)
- [贡献指南（简体中文）](../CONTRIBUTING.zh-CN.md)
- [Code of Conduct](../CODE_OF_CONDUCT.md)
- [Security Policy](../SECURITY.md)

## Extension 开发体系

- [Keiko 插件开发指南](./extension-development.md)
- [扩展开发参考](./extensions/README.md)
- [官方扩展源码示例](../examples/extensions/README.md)
- [内部 HTTP/SSE 客户端边界](./architecture/gateway-client.md)

## 当前产品与实现

- [产品功能全景与控制台指南](./product/overview.md)
- [对话工作台 UI 与动效优化（首轮源码已完成，待运行验收）](./specs/ui-and-motion-improvements.md)
- [架构设计规格书](./architecture/agent-service.md)
- [Pi 文档参考](./architecture/pi-docs.md)
- [Gateway 安装与服务管理](./gateway-installation.md)
- [Gateway 配置参考](./configuration.md)
- [托管浏览器使用指南](./managed-browser.md)
- [构建与发布](./build-and-release.md)
- [统一 npm 分发与桌面启动应用规格（业务构建与服务包装配已接入源码，安装更新及桌面待实施）](./specs/npm-distribution-and-desktop-launcher.md)
- [编码规范](./coding-guidelines.md)
- [数据库 DDL 维护](./database-schema.md)
- [会话 SQLite 存储与流式缓冲规格](./specs/sqlite-session-storage.md)
- [渠道收发消息单表规格](./specs/channel-messages.md)
- [渠道架构重做方案](./specs/channel-architecture-redesign.md)
- [Agent 记忆能力调整方案（讨论稿，尚未实施）](./specs/agent-memory-improvements.md)
- [项目规划与路线图](./project/roadmap.md)
- [版本发布记录 (Changelog)](./release/CHANGELOG.md)
- [Alpha 与正式版发布操作手册](./release/handbook.md)
- [标签发布说明与操作流程](./release/README.md)

## 现行 HTTP/SSE 传输参考

- [HTTP 接口与 SSE 规范](./reference/http/README.md)
- [数字错误码](./reference/http/errors.md)
- [公共对象字段表](./reference/http/schemas.md)
- [现行扩展管理与调用协议](./reference/http/extensions.md)
- [Agent 查询与会话选择接口](./reference/http/agents.md)
- [共享业务 Job 查询、重试与取消](./reference/http/jobs.md)
- [Agent 文件记忆接口](./reference/http/memory.md)
- [系统 Trace 与性能统计接口](./reference/http/traces.md)
- [对话附件、鉴权下载与会话文件分页](./reference/http/attachments.md)
- [消息渠道状态与收口接口](./reference/http/channels.md)
- [模型供应商接口](./reference/http/model-providers.md)
- [Project 与项目会话接口](./reference/http/projects.md)
- [Git 工作树管理与会话选择](./reference/http/worktrees.md)
