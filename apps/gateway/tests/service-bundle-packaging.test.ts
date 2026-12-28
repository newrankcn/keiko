import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  resolveGatewayAppRoot,
  resolveGatewayDistPath,
  resolveGatewayDrizzleDir,
  resolveGatewayPackageJsonPath,
} from '../src/infrastructure/app-root.js'
import {
  bundleServiceApp,
  isAllowedServiceExternal,
  SERVICE_EXTERNAL_PACKAGES,
} from '../../../scripts/native/bundle-service-app.mjs'
import { planProductionTree } from '../../../scripts/native/production-tree.mjs'
import {
  buildDesktopTargetOverrides,
  shouldCollectDesktopArtifact,
} from '../../../scripts/release/desktop.mjs'

const REPO_ROOT = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)))
const tempDirs: string[] = []

function createTempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-bundle-pkg-test-')))
  tempDirs.push(dir)
  return dir
}

function writeText(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content, 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('gateway app-root resolution', () => {
  it('resolves keiko app root identically from nested dist modules and top-level bundled cli.js', () => {
    const workspace = createTempDir()
    const appDir = path.join(workspace, 'service', 'app')
    writeText(path.join(appDir, 'package.json'), JSON.stringify({ name: 'keiko', version: '0.3.6' }))
    const topCli = path.join(appDir, 'dist', 'cli.js')
    const nestedModule = path.join(appDir, 'dist', 'infrastructure', 'database', 'storage-initialization.js')
    writeText(topCli, '')
    writeText(nestedModule, '')

    expect(resolveGatewayAppRoot(pathToFileURL(topCli).href)).toBe(appDir)
    expect(resolveGatewayAppRoot(pathToFileURL(nestedModule).href)).toBe(appDir)
    expect(resolveGatewayAppRoot()).toBe(path.join(REPO_ROOT, 'apps', 'gateway'))
    expect(resolveGatewayDistPath('cli.js')).toBe(path.join(REPO_ROOT, 'apps', 'gateway', 'dist', 'cli.js'))
    expect(resolveGatewayDrizzleDir('global')).toBe(path.join(REPO_ROOT, 'apps', 'gateway', 'drizzle', 'global'))
    expect(resolveGatewayPackageJsonPath()).toBe(path.join(REPO_ROOT, 'apps', 'gateway', 'package.json'))
  })
})

describe('service runtime bundler and external closure', () => {
  it('matches builtins, exact externals, and subpaths without prefix false positives', () => {
    expect(isAllowedServiceExternal('node:fs')).toBe(true)
    expect(isAllowedServiceExternal('path')).toBe(true)
    expect(isAllowedServiceExternal('better-sqlite3')).toBe(true)
    expect(isAllowedServiceExternal('quickjs-wasi/quickjs.wasm')).toBe(true)
    expect(isAllowedServiceExternal('@earendil-works/pi-tui/dist/index.js')).toBe(true)
    expect(isAllowedServiceExternal('npm/package.json')).toBe(true)
    expect(isAllowedServiceExternal('npm-package-arg')).toBe(false)
    expect(isAllowedServiceExternal('openai')).toBe(false)
  })

  it('bundles all 5 service entrypoints, inlines ws-client, allows absent optional requires, and preserves static assets', async () => {
    const workspace = createTempDir()
    const stagedApp = path.join(workspace, 'staged-app')
    const outputApp = path.join(workspace, 'output-app')

    writeText(path.join(stagedApp, 'package.json'), JSON.stringify({ name: 'keiko', version: '0.3.6', type: 'module' }))
    writeText(path.join(stagedApp, 'LICENSE'), 'Apache-2.0\n')
    writeText(path.join(stagedApp, 'dist/update-worker.mjs'), 'export default 1;\n')
    writeText(path.join(stagedApp, 'dist/web/index.html'), '<!doctype html>\n')
    writeText(path.join(stagedApp, 'drizzle/global/0000_baseline.sql'), '-- baseline\n')
    writeText(path.join(stagedApp, 'skills/keiko-guide/SKILL.md'), '# guide\n')
    writeText(path.join(stagedApp, 'native/manifest.cjs'), 'module.exports = {};\n')

    // 模拟 @fastify/websocket -> 嵌套 ws（含未安装的 optional require('bufferutil')）
    writeText(
      path.join(stagedApp, 'node_modules/@fastify/websocket/package.json'),
      JSON.stringify({ name: '@fastify/websocket', version: '11.2.0', main: 'index.js' }),
    )
    writeText(
      path.join(stagedApp, 'node_modules/@fastify/websocket/index.js'),
      'module.exports = function plugin() {};\n',
    )
    writeText(
      path.join(stagedApp, 'node_modules/@fastify/websocket/node_modules/ws/package.json'),
      JSON.stringify({ name: 'ws', version: '8.21.3', main: 'index.js' }),
    )
    writeText(
      path.join(stagedApp, 'node_modules/@fastify/websocket/node_modules/ws/index.js'),
      `let optionalAccel = null;
try { optionalAccel = require('bufferutil'); } catch {}
module.exports = class SyntheticWebSocket { static accel = optionalAccel; };
`,
    )

    // 模拟纯 JS 依赖与 external 依赖
    writeText(
      path.join(stagedApp, 'node_modules/pure-helper/package.json'),
      JSON.stringify({ name: 'pure-helper', version: '1.0.0', type: 'module', main: 'index.js' }),
    )
    writeText(
      path.join(stagedApp, 'node_modules/pure-helper/index.js'),
      'export const helperTag = "inlined-pure-helper";\n',
    )
    writeText(
      path.join(stagedApp, 'node_modules/better-sqlite3/package.json'),
      JSON.stringify({ name: 'better-sqlite3', version: '13.0.3', main: 'index.js' }),
    )
    writeText(
      path.join(stagedApp, 'node_modules/better-sqlite3/index.js'),
      'module.exports = function Database() {};\n',
    )
    writeText(
      path.join(stagedApp, 'node_modules/@silvia-odwyer/photon-node/package.json'),
      JSON.stringify({ name: '@silvia-odwyer/photon-node', version: '0.3.4', main: 'index.js' }),
    )
    writeText(
      path.join(stagedApp, 'node_modules/@silvia-odwyer/photon-node/index.js'),
      'module.exports = { resize() {} };\n',
    )

    // 模拟 5 个入口
    writeText(
      path.join(stagedApp, 'dist/infrastructure/browser/ws-client.js'),
      `import { createRequire } from 'node:module';
export function loadWsClient() { return createRequire(import.meta.url)('ws'); }
`,
    )
    writeText(
      path.join(stagedApp, 'dist/cli.js'),
      `#!/usr/bin/env node
import Database from 'better-sqlite3';
import { helperTag } from 'pure-helper';
import { loadWsClient } from './infrastructure/browser/ws-client.js';
export const bundledFlag = typeof PI_BUNDLED_NODE !== 'undefined' && PI_BUNDLED_NODE;
export const summary = { db: typeof Database, helperTag, ws: loadWsClient().name };
`,
    )
    writeText(
      path.join(stagedApp, 'dist/extension-host-entry.js'),
      `import { helperTag } from 'pure-helper';
export function extensionCreateRequire() { return helperTag; }
`,
    )
    writeText(
      path.join(stagedApp, 'dist/infrastructure/telemetry/storage-worker.js'),
      `import Database from 'better-sqlite3';
export const workerDb = typeof Database;
`,
    )
    writeText(
      path.join(stagedApp, 'node_modules/@earendil-works/pi-coding-agent/dist/extensions/codemode/worker.js'),
      `import { parentPort } from 'node:worker_threads';
export const hasPort = Boolean(parentPort);
`,
    )
    writeText(
      path.join(stagedApp, 'node_modules/@earendil-works/pi-coding-agent/dist/utils/image-resize-worker.js'),
      `import photon from '@silvia-odwyer/photon-node';
export const hasResize = typeof photon.resize === 'function';
`,
    )

    const result = await bundleServiceApp({
      stagedAppDir: stagedApp,
      outputAppDir: outputApp,
      repoRoot: REPO_ROOT,
      externals: SERVICE_EXTERNAL_PACKAGES,
    })

    expect(result.entries.map((entry) => entry.outfile)).toEqual([
      'dist/cli.js',
      'dist/extension-host-entry.js',
      'dist/infrastructure/telemetry/storage-worker.js',
      'dist/codemode-worker.js',
      'dist/image-resize-worker.js',
    ])

    const cliBundle = fs.readFileSync(path.join(outputApp, 'dist/cli.js'), 'utf8')
    expect(cliBundle.startsWith('#!/usr/bin/env node\n')).toBe(true)
    expect(cliBundle).toContain('inlined-pure-helper')
    expect(cliBundle).toContain('SyntheticWebSocket')
    expect(cliBundle).toContain('from "better-sqlite3"')

    const codemodeBundle = fs.readFileSync(path.join(outputApp, 'dist/codemode-worker.js'), 'utf8')
    expect(codemodeBundle).not.toMatch(/\bimport\.meta\b/)

    const hostBundle = fs.readFileSync(path.join(outputApp, 'dist/extension-host-entry.js'), 'utf8')
    expect(hostBundle).toContain('extensionCreateRequire')

    expect(fs.existsSync(path.join(outputApp, 'dist/update-worker.mjs'))).toBe(true)
    expect(fs.existsSync(path.join(outputApp, 'dist/web/index.html'))).toBe(true)
    expect(fs.existsSync(path.join(outputApp, 'drizzle/global/0000_baseline.sql'))).toBe(true)
    expect(fs.existsSync(path.join(outputApp, 'skills/keiko-guide/SKILL.md'))).toBe(true)
    expect(fs.existsSync(path.join(outputApp, 'native/manifest.cjs'))).toBe(true)
    expect(fs.existsSync(path.join(outputApp, 'node_modules'))).toBe(false)
  })

  it('copies only requested external packages and their transitive closure via copyExternalsTo', () => {
    const workspace = createTempDir()
    const gatewayRoot = path.join(workspace, 'gateway')
    const destination = path.join(workspace, 'out')

    writeText(
      path.join(gatewayRoot, 'package.json'),
      JSON.stringify({
        name: 'keiko',
        version: '0.3.6',
        dependencies: {
          'pure-sdk': '1.0.0',
          'better-sqlite3': '13.0.3',
        },
      }),
    )
    writeText(path.join(gatewayRoot, 'dist/cli.js'), '')
    writeText(path.join(gatewayRoot, 'dist/update-worker.mjs'), '')
    writeText(path.join(gatewayRoot, 'dist/web/index.html'), '')
    writeText(path.join(gatewayRoot, 'skills/keiko-guide/SKILL.md'), '')
    for (const role of ['global', 'agent', 'telemetry']) {
      writeText(path.join(gatewayRoot, 'drizzle', role, '0000_baseline.sql'), '')
      writeText(path.join(gatewayRoot, 'drizzle', role, 'meta/_journal.json'), '{}')
    }

    writeText(
      path.join(gatewayRoot, 'node_modules/pure-sdk/package.json'),
      JSON.stringify({ name: 'pure-sdk', version: '1.0.0' }),
    )
    writeText(path.join(gatewayRoot, 'node_modules/pure-sdk/index.js'), 'export default 1;\n')

    writeText(
      path.join(gatewayRoot, 'node_modules/better-sqlite3/package.json'),
      JSON.stringify({ name: 'better-sqlite3', version: '13.0.3', dependencies: { 'node-addon-api': '8.0.0' } }),
    )
    writeText(path.join(gatewayRoot, 'node_modules/better-sqlite3/lib/index.js'), 'module.exports = {};\n')
    writeText(path.join(gatewayRoot, 'node_modules/better-sqlite3/prebuilds/win32-x64.node'), 'fake-pe')

    writeText(
      path.join(gatewayRoot, 'node_modules/node-addon-api/package.json'),
      JSON.stringify({ name: 'node-addon-api', version: '8.0.0' }),
    )
    writeText(path.join(gatewayRoot, 'node_modules/node-addon-api/index.js'), 'module.exports = {};\n')

    const tree = planProductionTree(gatewayRoot, { platform: 'win32', arch: 'x64' })
    tree.copyExternalsTo(destination, ['better-sqlite3'])

    expect(fs.existsSync(path.join(destination, 'node_modules/better-sqlite3/prebuilds/win32-x64.node'))).toBe(true)
    expect(fs.existsSync(path.join(destination, 'node_modules/node-addon-api/package.json'))).toBe(true)
    expect(fs.existsSync(path.join(destination, 'node_modules/pure-sdk'))).toBe(false)
  })

  it('wires Windows NSIS single-pass service.tar extraction hook safely', () => {
    const builderConfig = fs.readFileSync(path.join(REPO_ROOT, 'apps/desktop/electron-builder.yml'), 'utf8')
    const nsisHook = fs.readFileSync(path.join(REPO_ROOT, 'apps/desktop/build/installer.nsh'), 'utf8')

    expect(builderConfig).toContain('include: build/installer.nsh')
    expect(nsisHook).toContain('!macro customInstall')
    expect(nsisHook).toContain('$INSTDIR\\resources\\service.tar')
    expect(nsisHook).toContain('$WINDIR\\Sysnative\\tar.exe')
    expect(nsisHook).toContain('/SD IDOK')
    expect(nsisHook).toContain('Delete "$INSTDIR\\resources\\service.tar"')
  })

  it('filters debug metadata, dmg blockmaps, and unsigned differential artifacts cleanly', () => {
    expect(shouldCollectDesktopArtifact('builder-debug.yml', { signed: false })).toBe(false)
    expect(shouldCollectDesktopArtifact('builder-debug.yml', { signed: true })).toBe(false)
    expect(shouldCollectDesktopArtifact('Keiko-0.3.6-darwin-arm64.dmg.blockmap', { signed: false })).toBe(false)
    expect(shouldCollectDesktopArtifact('Keiko-0.3.6-darwin-arm64.dmg.blockmap', { signed: true })).toBe(false)

    expect(shouldCollectDesktopArtifact('Keiko-0.3.6-darwin-arm64.dmg', { signed: false })).toBe(true)
    expect(shouldCollectDesktopArtifact('Keiko-0.3.6-win32-x64-setup.exe', { signed: false })).toBe(true)
    expect(shouldCollectDesktopArtifact('latest-mac.yml', { signed: false })).toBe(true)
    expect(shouldCollectDesktopArtifact('latest.yml', { signed: false })).toBe(true)
    expect(shouldCollectDesktopArtifact('alpha-mac.yml', { signed: false })).toBe(true)

    expect(shouldCollectDesktopArtifact('Keiko-0.3.6-darwin-arm64.zip.blockmap', { signed: false })).toBe(false)
    expect(shouldCollectDesktopArtifact('Keiko-0.3.6-win32-x64-setup.exe.blockmap', { signed: false })).toBe(false)
    expect(shouldCollectDesktopArtifact('Keiko-0.3.6-darwin-arm64.zip.blockmap', { signed: true })).toBe(true)
    expect(shouldCollectDesktopArtifact('Keiko-0.3.6-win32-x64-setup.exe.blockmap', { signed: true })).toBe(true)

    expect(
      buildDesktopTargetOverrides({
        isMac: true,
        hasMacOfficialCert: false,
        hasMacNotarize: false,
        hasWinOfficialCert: false,
      }),
    ).toEqual({
      mac: { identity: null, notarize: false, target: [{ target: 'dmg' }] },
    })

    expect(
      buildDesktopTargetOverrides({
        isMac: true,
        hasMacOfficialCert: true,
        hasMacNotarize: true,
        hasWinOfficialCert: false,
      }),
    ).toEqual({
      mac: { notarize: true, target: [{ target: 'dmg' }, { target: 'zip' }] },
      dmg: { writeUpdateInfo: false },
    })

    expect(
      buildDesktopTargetOverrides({
        isMac: false,
        hasMacOfficialCert: false,
        hasMacNotarize: false,
        hasWinOfficialCert: false,
      }),
    ).toEqual({
      nsis: { differentialPackage: false },
    })

    expect(
      buildDesktopTargetOverrides({
        isMac: false,
        hasMacOfficialCert: false,
        hasMacNotarize: false,
        hasWinOfficialCert: true,
      }),
    ).toEqual({})
  })
})
