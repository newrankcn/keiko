# Alpha 与 Release 发布手册

> 详尽构建原理、桌面打包与 npm 发布见 [构建与发布](../build-and-release.md)；标签解析细则见 [标签发布说明](./README.md)；流水线见 [`release.yml`](../../.github/workflows/release.yml)。

## 核心规则

| 项目 | Alpha（预发布） | Release（正式版） |
| --- | --- | --- |
| 目标分支 `BRANCH` | `alpha`（支持从 `dev` 或其他分支直接合并进入） | `main`（支持从 `alpha`、`dev` 或其他分支直接合并进入） |
| 版本 `VERSION` / Tag | `X.Y.Z-alpha.N` / `vX.Y.Z-alpha.N` | `X.Y.Z` / `vX.Y.Z` |
| CI 自动发布（不含 npm） | Linux 服务包 + GitHub Pre-release + `alpha` 渠道（含 OSS，不动 `install.sh`） | Linux 服务包 + GitHub Release + `stable` 渠道 + `install.sh`（含 OSS） |
| 额外步骤 | 发前合并目标分支进 `alpha`；如有独有提交，发后回合 `dev` | 前：合并目标分支进 `main`；后：按需回合 `alpha` 与 `dev` |

> Alpha/Release 的 Tag 发布触发 GitHub/Linux 发行工作流；OSS 是否同步取决于流水线凭据配置。该流程不会发布 npm 六包；npm 发布是独立操作，仅在明确要求发布 npm 包时执行。

**三条铁律**：
1. **先推分支再推 Tag**：CI 会校验正式版可达自 `origin/main`（或 `origin/release/*`）、预发布可达自 `origin/alpha`。
2. **常驻分支禁止 Squash / Rebase**：`dev`、`alpha`、`main` 互合一律普通 Merge 或 Fast-Forward。
3. **打 Tag 防删 `#` 标题**：必加 `--cleanup=verbatim`（手写编辑器用 `git -c core.commentChar=';' tag -a`），打完跑 `pnpm release:notes` 校验。

> 环境：Node `>= 24.18.0`（[`.nvmrc`](../../.nvmrc)）、`pnpm@11.10.0`、工作区干净且 `CI` 通过。多 worktree（`dev/`、`alpha/`、`main/`）直接切目录替代 `git checkout`。

---

## 一、统一发布流程

> - **发 Alpha**：先执行 **步骤 1（合并至 `alpha`）** → **步骤 2** → 如有独有提交执行 **步骤 3（回合 `dev`）**。
> - **发 Release**：依次执行 **步骤 1（合并至 `main`） → 步骤 2 → 步骤 3（回合 `alpha` 与 `dev`）**。

### 步骤 1：将待发布分支合入目标发版分支（`alpha` 或 `main`）

```sh
BRANCH="alpha"          # Release 改为 main
SOURCE="origin/dev"     # 按需改为 origin/alpha、origin/feat/* 或其他源分支

git fetch origin --prune --tags
git checkout "$BRANCH" && git pull --ff-only origin "$BRANCH"
git merge --no-ff "$SOURCE" -m "Merge branch '${SOURCE#origin/}' into ${BRANCH}"   # 无分叉也可用 --ff-only；常驻分支间严禁 Squash / Rebase
```

### 步骤 2（通用）：定版、推分支、打 Tag 并触发 GitHub/OSS 发行（不发布 npm）

```sh
# 1. 设置参数（按需切换 Alpha / Release）
BRANCH="alpha"            # Release 改为 main
VERSION="0.3.10-alpha.1"  # Release 改为如 0.3.10

# 2. 同步分支并查看变更（Alpha 对比上一 Tag；Release 对比上一稳定 Tag）
git fetch origin --prune --tags
git checkout "$BRANCH" && git pull --ff-only origin "$BRANCH"
if [[ "$BRANCH" == "main" ]]; then
  BASE_TAG=$(git tag --merged HEAD --list 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1)
else
  BASE_TAG=$(git describe --tags --abbrev=0)
fi
git log --oneline "${BASE_TAG}..HEAD"

# 3. 本地验收（推荐）
pnpm run check

# 4. 设版本、同步锁文件并先推分支
pnpm version:set "$VERSION"
pnpm install --lockfile-only --ignore-scripts
git status --short

git add package.json packages/{protocol,workspace,mcp-runtime,extension-runtime,pi-runtime}/package.json apps/gateway/package.json pnpm-lock.yaml
git commit -m "chore(release): 将包版本设置为 ${VERSION}"
git push origin "$BRANCH"

# 5. 打附注标签并校验（Release 需汇总自上一稳定版的完整用户可见变更）
git tag -a --cleanup=verbatim "v${VERSION}" -F - <<'EOF'
一句话版本摘要。

比较基线：v0.3.3

### 新增功能
- ...

### 问题修复
- ...
EOF
pnpm release:notes

# 6. 推 Tag 触发 Release 流水线（待 GitHub Actions 运行成功即可）
git push origin "refs/tags/v${VERSION}"
```

### 步骤 3（按需）：将发版提交回合常驻分支

- **发 Alpha 后**：如 `alpha` 含有直接合入或仅在 `alpha` 上的修复/版本提交，普通 Merge 回合 `dev`。
- **发 Release 后**：将 `main`（含正式版号提交）按需普通 Merge 回合 `alpha` 与 `dev`。

```sh
# 示例：将 main 回合 alpha 与 dev（发 Alpha 后仅需回合 dev）
for TARGET in alpha dev; do
  git checkout "$TARGET" && git pull --ff-only origin "$TARGET"
  git merge origin/main
  git push origin "$TARGET"
done
```

---

## 二、标签正文格式

- 首段为非空摘要；可选加一行 `比较基线：vX.Y.Z`（须为当前提交祖先且低于目标版本）。
- 仅允许以下 `##` / `###` 分类标题（至少填 1 条 `- ` 或 `* ` 列表，多行续行缩进 ≥ 2 空格）：
  - `新增功能` / `新增` / `Added`
  - `改进` / `Changed`
  - `问题修复` / `修复` / `Fixed`
  - `重要变更` / `升级注意事项` / `Breaking Changes`
  - `已知问题` / `Known Issues`
- CI 自动取标签正文作为 GitHub Release 说明，并在末尾追加 `Full Changelog` 对比链接。

---

## 三、其他场景与排错

- **CI 干跑 / 手动补发**：GitHub Actions → `Release` → `Run workflow`（`publish=false` 干跑，`publish=true` 正式发布）。
- **紧急热修**：从 `main` 切 `hotfix/*`（或从稳定 Tag 切 `release/0.x`）修复并按正式版发 `vX.Y.(Z+1)`，发完及时普通 Merge 回合 `alpha` 与 `dev`。
- **可选的 npm 六包发布（独立流程）**：仅在明确要求发布 npm 包时，在对应 Tag 提交上执行 `pnpm release:notes && pnpm build --from-tag && pnpm run deploy`（勿用 pnpm 内置 `pnpm deploy`）；此操作不属于 Alpha/Release 的 Tag 发布步骤。
- **常见排错**：
  - 漏推分支被 CI 拦住：补推对应分支后在 Actions 点 **Re-run**。
  - Tag 漏标题或未推前漏改代码：`git tag -d v<版本>` 重打。
  - 已对外发布后发现问题：**禁止覆写已发版本号**，直接递增版本（如 `alpha.1 → alpha.2` 或补丁号 `+1`）重发。
  - OSS 同步超时：CI 已做“先 `immutable` 后 `channels`”与断点续传，直接 **Re-run failed jobs**。
