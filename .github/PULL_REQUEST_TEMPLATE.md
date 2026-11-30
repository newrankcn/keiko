## Summary / 变更说明

<!-- Briefly explain what this PR does and why / 简要说明本次 PR 的改动目的与核心内容 -->

## Related Issue / 关联 Issue

<!-- e.g. Closes #123 / 例如 Closes #123 -->

## Type of Change / 变更类型

- [ ] `feat`: New feature / 新功能
- [ ] `fix`: Bug fix / 缺陷修复
- [ ] `docs`: Documentation only / 文档更新
- [ ] `refactor`: Code refactoring / 代码重构
- [ ] `perf`: Performance improvement / 性能优化
- [ ] `test`: Tests / 测试补充
- [ ] `build` / `ci` / `chore`: Tooling, build, or maintenance / 构建、CI 或维护

## Verification / 验证说明

<!-- Describe how you verified this change (commands run, scenarios tested, screenshots if UI changed) / 说明验证方式、已运行命令与关键测试场景（涉及 UI 请附截图） -->

## Checklist / 提交前自检

- [ ] PR title follows Conventional Commits (e.g. `feat(gateway): ...`) / PR 标题符合 Conventional Commits 规范
- [ ] Passed `pnpm run check` locally (`check:arch`, `build:source`, `lint`, `test`) / 已在本地通过 `pnpm run check`
- [ ] Follows unidirectional dependency rule (`apps/* -> packages/* -> packages/protocol`) and strict TS ESM (`import type`, `.js` extensions) / 遵守单向依赖与严格 TypeScript ESM 规范
- [ ] Updated relevant documentation if behavior, API, or config changed (`docs/configuration.md`, `docs/reference/http/*`, etc.) / 若涉及行为、接口或配置变更，已同步更新对应文档
- [ ] Included reversible/upgrade-safe Drizzle SQL migrations if SQLite schema changed / 若涉及数据库变更，已补充符合升级链的 Drizzle 迁移
- [ ] Added or updated unit tests for new behavior or bug fixes / 已为新增逻辑或修复补充单元测试
