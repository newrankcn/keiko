import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { packages as releasePackages, readJson, releaseTag } from '../release/common.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const INTERNAL_CONFIG_PACKAGES = new Set([
  '@keiko/typescript-config',
  '@keiko/eslint-config',
  '@keiko/vitest-config',
])

/**
 * 扫描 `apps/*` 与 `packages/*` 下的全部工作区包清单。
 * @returns 工作区包元数据列表
 */
function discoverWorkspacePackages() {
  const discovered = []
  for (const layer of ['apps', 'packages']) {
    const parentDir = path.join(repoRoot, layer)
    if (!fs.existsSync(parentDir)) continue
    for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const manifestPath = path.join(parentDir, entry.name, 'package.json')
      if (!fs.existsSync(manifestPath)) continue
      const manifest = readJson(manifestPath)
      discovered.push({
        layer,
        dir: path.posix.join(layer, entry.name),
        manifestPath,
        manifest,
      })
    }
  }
  return discovered
}

/**
 * 收集单个包对同仓业务包的 workspace 依赖，忽略纯工程配置包。
 * @param {Record<string, unknown>} manifest 包清单
 * @param {Set<string>} knownNames 同仓已知包名集合
 * @returns {string[]} 依赖的同仓业务包名数组
 */
function collectWorkspaceDeps(manifest, knownNames) {
  const sections = ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']
  const deps = new Set()
  for (const section of sections) {
    const record = manifest[section]
    if (!record || typeof record !== 'object') continue
    for (const [depName, spec] of Object.entries(record)) {
      if (INTERNAL_CONFIG_PACKAGES.has(depName)) continue
      if (typeof spec === 'string' && spec.startsWith('workspace:') && knownNames.has(depName)) {
        deps.add(depName)
      }
    }
  }
  return [...deps]
}

/**
 * 校验单向依赖边界：`apps/* -> packages/* -> packages/protocol`，并检测包级循环依赖。
 * @param {ReturnType<typeof discoverWorkspacePackages>} workspacePackages 工作区包列表
 * @param {string[]} errors 收集错误列表
 */
function checkDependencyGraph(workspacePackages, errors) {
  const byName = new Map(workspacePackages.map((pkg) => [pkg.manifest.name, pkg]))
  const knownNames = new Set(byName.keys())
  const adjacency = new Map()

  for (const pkg of workspacePackages) {
    const name = pkg.manifest.name
    const deps = collectWorkspaceDeps(pkg.manifest, knownNames)
    adjacency.set(name, deps)

    for (const depName of deps) {
      const target = byName.get(depName)
      if (!target) continue

      if (name === '@keiko/protocol') {
        errors.push(`[arch] @keiko/protocol 禁止依赖同仓其他业务包：${depName}`)
      }
      if (pkg.layer === 'packages' && target.layer === 'apps') {
        errors.push(`[arch] 禁止反向依赖：${name} (${pkg.dir}) 依赖了应用层 ${depName} (${target.dir})`)
      }
      if (pkg.layer === 'apps' && target.layer === 'apps') {
        errors.push(`[arch] 禁止应用层同级互赖：${name} (${pkg.dir}) 依赖了 ${depName} (${target.dir})`)
      }
    }
  }

  // DFS 检测工作区包级循环依赖
  const state = new Map() // 0/undefined: unvisited, 1: visiting, 2: visited
  const stack = []
  function dfs(node) {
    state.set(node, 1)
    stack.push(node)
    for (const next of adjacency.get(node) ?? []) {
      if (state.get(next) === 1) {
        const cycleStart = stack.indexOf(next)
        const cycle = [...stack.slice(cycleStart), next].join(' -> ')
        errors.push(`[arch] 检测到包级循环依赖：${cycle}`)
      } else if (!state.get(next)) {
        dfs(next)
      }
    }
    stack.pop()
    state.set(node, 2)
  }

  for (const name of adjacency.keys()) {
    if (!state.get(name)) dfs(name)
  }
}

/**
 * 校验开源许可文件、六大发布业务包版本/许可一致性与全部工作区包的 Apache-2.0 声明。
 * @param {ReturnType<typeof discoverWorkspacePackages>} workspacePackages 工作区包列表
 * @param {string[]} errors 收集错误列表
 */
function checkLicenseAndReleaseManifests(workspacePackages, errors) {
  const licensePath = path.join(repoRoot, 'LICENSE')
  if (!fs.existsSync(licensePath)) {
    errors.push('[license] 仓库根目录缺少 LICENSE 文件')
  } else {
    const text = fs.readFileSync(licensePath, 'utf8')
    if (!text.includes('Apache License') || !text.includes('Version 2.0')) {
      errors.push('[license] LICENSE 文件内容不符合 Apache License 2.0')
    }
  }

  if (!fs.existsSync(path.join(repoRoot, 'NOTICE'))) {
    errors.push('[license] 仓库根目录缺少 NOTICE 文件')
  }

  const rootManifest = readJson(path.join(repoRoot, 'package.json'))
  if (rootManifest.license !== 'Apache-2.0') {
    errors.push(`[license] 根 package.json 的 license 必须为 Apache-2.0，当前为：${rootManifest.license ?? '未设置'}`)
  }

  try {
    releaseTag(rootManifest.version)
  } catch (error) {
    errors.push(`[version] 根 package.json 版本号非法：${error instanceof Error ? error.message : String(error)}`)
  }

  for (const pkg of workspacePackages) {
    if (pkg.manifest.license !== 'Apache-2.0') {
      errors.push(`[license] ${pkg.dir}/package.json 的 license 必须为 Apache-2.0`)
    }
  }

  for (const releasePkg of releasePackages) {
    const manifestPath = path.join(repoRoot, releasePkg.directory, 'package.json')
    if (!fs.existsSync(manifestPath)) {
      errors.push(`[release] 缺少业务包清单：${releasePkg.directory}/package.json`)
      continue
    }
    const manifest = readJson(manifestPath)
    if (manifest.name !== releasePkg.name) {
      errors.push(`[release] ${releasePkg.directory}/package.json 包名应为 ${releasePkg.name}，实际为 ${manifest.name}`)
    }
    if (manifest.private) {
      errors.push(`[release] 发布业务包 ${releasePkg.name} 不能标记为 private`)
    }
    if (manifest.version !== rootManifest.version) {
      errors.push(`[version] ${releasePkg.name} (${manifest.version}) 与根版本 (${rootManifest.version}) 不一致`)
    }
  }
}

/**
 * 防止私有 npm 仓库配置或认证凭据重新进入仓库根 .npmrc。
 * @param {string[]} errors 收集错误列表
 */
function checkNoPrivateNpmrc(errors) {
  const npmrcPath = path.join(repoRoot, '.npmrc')
  if (!fs.existsSync(npmrcPath)) return
  const content = fs.readFileSync(npmrcPath, 'utf8')
  if (/packages\.aliyun\.com|_authToken|_auth\s*=|_password\s*=/i.test(content)) {
    errors.push('[hygiene] 根 .npmrc 禁止包含私有源或认证凭据配置，请改用本机 ~/.npmrc')
  }
}

function main() {
  const errors = []
  const workspacePackages = discoverWorkspacePackages()
  checkDependencyGraph(workspacePackages, errors)
  checkLicenseAndReleaseManifests(workspacePackages, errors)
  checkNoPrivateNpmrc(errors)

  if (errors.length > 0) {
    console.error(`Keiko 架构与开源合规检查失败（共 ${errors.length} 项）：`)
    for (const message of errors) {
      console.error(`  - ${message}`)
    }
    process.exitCode = 1
    return
  }

  console.log(`Keiko 架构与开源合规检查通过（已校验 ${workspacePackages.length} 个工作区包与 ${releasePackages.length} 个业务发布包）。`)
}

main()
