# 研发与编码规范 (Coding Guidelines)

## 1. 架构原则
- **协议优先**：核心领域模型与接口契约集中维护在 `packages/protocol` 中，作为唯一真相源，不依赖任何第三方运行时。
- **单向依赖**：
  `apps/*` → `packages/*` → `packages/protocol`
  严禁同层或反向循环依赖。
- **状态机与不变量**：
  - Session 最多一个未结束 Run（由 SQLite 条件唯一索引硬保证）；同一目录下不同 Session 可并行。
  - 所有副作用操作在分发前均需通过 `PiToolRuntime` 进行策略判断（allow / ask / deny）并持久化意图。
  - Pi 默认工具、工作目录 Extension、Skill 和上下文文件保持关闭，只允许宿主显式注入的能力。

## 2. 代码与注释要求
- 严格 TypeScript ESM 体系（`"type": "module"`, `NodeNext`）；相对导入带 `.js` 后缀，纯类型导入使用 `import type`。
- 公开 API、核心业务函数、接口和关键契约必须补充语义注释，清晰说明目的、约束与异常边界。
- 单元测试存放在各子包独立的 `tests/` 目录（如 `packages/<pkg>/tests/*.test.ts`），不混入 `src/` 以保持编译发布产物纯净。
- 提交 PR 前须通过统一验收门禁 `pnpm run check`（顺序执行 `check:arch`、`build:source`、`lint`、`test`）。
