import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { DesktopRuntimeEnvironment } from '../src/main/env.js'
import { GatewaySupervisor } from '../src/main/gateway-supervisor.js'
import type { GatewaySupervisorSnapshot } from '../src/main/gateway-supervisor.js'

const DESKTOP_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-supervisor-test-'))
  tempDirs.push(dir)
  return dir
}

function makeRuntimeEnv(dataRoot: string, cliPath: string): DesktopRuntimeEnvironment {
  return {
    environment: 'development',
    isPackaged: false,
    appDisplayName: 'Keiko (Dev)',
    userDataFolderName: 'Keiko-Dev',
    appUserModelId: 'cn.newrank.keiko.desktop.dev',
    dataRoot,
    defaultPort: 16370,
    signingMode: 'unsigned',
    defaultUpdateChannel: 'stable',
    defaultUpdateSource: 'github',
    assetsDirectory: path.join(DESKTOP_ROOT, 'assets'),
    gatewayCommand: {
      executable: process.execPath,
      cliPath,
    },
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error('等待异步状态变化超时')
    }
    await new Promise((resolve) => setTimeout(resolve, 15))
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('GatewaySupervisor lifecycle transitions', () => {
  it('preserves startup error snapshot and stderr logs when child emits failure followed by stopped and exits', async () => {
    const dir = makeTempDir()
    const dataRoot = path.join(dir, 'data')
    const fakeCli = path.join(dir, 'fake-gateway.mjs')
    fs.writeFileSync(
      fakeCli,
      `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
rl.once('line', () => {
  process.stdout.write(JSON.stringify({
    version: 1,
    type: 'failure',
    stage: 'starting',
    code: 'GATEWAY_SERVICE_COMMAND_FAILED',
    message: '完整服务包核心资源缺失或大小不符：runtime/bin/node',
  }) + '\\n')
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ version: 1, type: 'stopped', exitCode: 1 }) + '\\n')
  }, 10)
  setTimeout(() => {
    process.stderr.write('Keiko desktop gateway (starting): 完整服务包核心资源缺失或大小不符：runtime/bin/node\\n')
    process.exit(1)
  }, 40)
})
`,
      'utf8',
    )

    const supervisor = new GatewaySupervisor(makeRuntimeEnv(dataRoot, fakeCli), () => '')
    const observedPhases: GatewaySupervisorSnapshot['phase'][] = []
    supervisor.subscribe((snapshot) => {
      observedPhases.push(snapshot.phase)
    })

    await supervisor.start()
    await waitUntil(() => {
      const snap = supervisor.getSnapshot()
      return snap.phase === 'error' && snap.recentLogs.some((line) => line.includes('Keiko desktop gateway (starting)'))
    })

    const finalSnapshot = supervisor.getSnapshot()
    expect(finalSnapshot.phase).toBe('error')
    if (finalSnapshot.phase === 'error') {
      expect(finalSnapshot.title).toBe('Keiko Gateway 启动失败')
      expect(finalSnapshot.message).toContain('完整服务包核心资源缺失或大小不符：runtime/bin/node')
      expect(finalSnapshot.canRetryStop).toBe(false)
      expect(finalSnapshot.recentLogs.some((line) => line.includes('Keiko desktop gateway (starting)'))).toBe(true)
    }
    expect(observedPhases).not.toContain('idle')
  })

  it('transitions to error instead of idle when child emits non-zero stopped without prior failure', async () => {
    const dir = makeTempDir()
    const dataRoot = path.join(dir, 'data')
    const fakeCli = path.join(dir, 'fake-gateway-nonzero-stop.mjs')
    fs.writeFileSync(
      fakeCli,
      `import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
rl.once('line', () => {
  process.stdout.write(JSON.stringify({ version: 1, type: 'stopped', exitCode: 2 }) + '\\n')
  process.exit(2)
})
`,
      'utf8',
    )

    const supervisor = new GatewaySupervisor(makeRuntimeEnv(dataRoot, fakeCli), () => '')
    await supervisor.start()

    const snapshot = supervisor.getSnapshot()
    expect(snapshot.phase).toBe('error')
    if (snapshot.phase === 'error') {
      expect(snapshot.message).toContain('退出码 2')
      expect(snapshot.canRetryStop).toBe(false)
    }
  })

  it.each([0, 1])('only hands off after the stop receipt and a normal child exit (exit code %i)', async (exitCode) => {
    const dir = makeTempDir()
    const dataRoot = path.join(dir, 'data')
    const fakeCli = path.join(dir, 'fake-gateway-ready.mjs')
    const receipt = path.join(dir, 'receipt')
    const release = path.join(dir, 'release')
    fs.writeFileSync(
      fakeCli,
      `import readline from 'node:readline'
import { existsSync, writeFileSync } from 'node:fs'
const rl = readline.createInterface({ input: process.stdin })
setTimeout(() => process.exit(2), 6000).unref()
rl.on('line', (line) => {
  const cmd = JSON.parse(line)
  if (cmd.type === 'start') {
    process.stdout.write(JSON.stringify({
      version: 1,
      type: 'ready',
      url: 'http://127.0.0.1:16370',
      gateway: {
        instanceId: 'inst-test',
        pid: process.pid,
        host: '127.0.0.1',
        port: 16370,
        version: '0.3.7',
        protocolVersion: 1,
        startedAt: '2026-12-29T00:00:00.000Z',
        state: 'ready',
        dataRoot: cmd.dataRoot,
        capabilities: [],
      },
    }) + '\\n')
  } else if (cmd.type === 'stop') {
    process.stdout.write(JSON.stringify({
      version: 1,
      type: 'stopped',
      requestId: cmd.requestId,
      exitCode: 0,
    }) + '\\n', () => writeFileSync(${JSON.stringify(receipt)}, ''))
    setInterval(() => {
      if (existsSync(${JSON.stringify(release)})) process.exit(${exitCode})
    }, 10)
  }
})
`,
      'utf8',
    )

    const supervisor = new GatewaySupervisor(makeRuntimeEnv(dataRoot, fakeCli), () => '')
    await supervisor.start()
    expect(supervisor.getSnapshot().phase).toBe('ready')

    let handedOff = false
    const install = supervisor.stop({ forUpdate: true }).then(
      () => { handedOff = true },
      (error: unknown) => error,
    )
    try {
      await waitUntil(() => fs.existsSync(receipt))
      expect(handedOff).toBe(false)
      expect(supervisor.getSnapshot().phase).toBe('stopping')
    } finally {
      fs.writeFileSync(release, '')
      await install
    }
    if (exitCode === 0) {
      expect(handedOff).toBe(true)
      expect(supervisor.getSnapshot().phase).toBe('idle')
    } else {
      expect(await install).toBeInstanceOf(Error)
      expect(handedOff).toBe(false)
      expect(supervisor.getSnapshot().phase).toBe('error')
      await expect(supervisor.stop({ forUpdate: true })).rejects.toThrow('未确认正常退出')
    }
  })
})

describe('afterPack syncSignedServiceManifest', () => {
  it('updates size and sha256 only for re-signed Mach-O entries in keiko-service.json', async () => {
    const afterPackUrl = pathToFileURL(path.join(DESKTOP_ROOT, 'build', 'after-pack.mjs')).href
    const mod = (await import(afterPackUrl)) as {
      syncSignedServiceManifest: (serviceDir: string, signedFiles: readonly string[]) => number
    }

    const dir = makeTempDir()
    const serviceDir = path.join(dir, 'service')
    const nodeFile = path.join(serviceDir, 'runtime', 'bin', 'node')
    const cliFile = path.join(serviceDir, 'app', 'dist', 'cli.js')
    fs.mkdirSync(path.dirname(nodeFile), { recursive: true })
    fs.mkdirSync(path.dirname(cliFile), { recursive: true })

    const signedNodeBytes = Buffer.from('signed-macho-binary-content-with-signature')
    const cliBytes = Buffer.from('console.log("unchanged")\n')
    fs.writeFileSync(nodeFile, signedNodeBytes)
    fs.writeFileSync(cliFile, cliBytes)

    const originalCliSha = crypto.createHash('sha256').update(cliBytes).digest('hex')
    const manifestPath = path.join(serviceDir, 'keiko-service.json')
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          kind: 'service',
          files: [
            { path: 'runtime/bin/node', size: 12, sha256: '0'.repeat(64), mode: 0o755 },
            { path: 'app/dist/cli.js', size: cliBytes.length, sha256: originalCliSha, mode: 0o755 },
          ],
        },
        null,
        2,
      ),
      'utf8',
    )

    const updated = mod.syncSignedServiceManifest(serviceDir, [nodeFile])
    expect(updated).toBe(1)

    const saved = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
      files: Array<{ path: string; size: number; sha256: string; mode: number }>
    }
    const expectedNodeSha = crypto.createHash('sha256').update(signedNodeBytes).digest('hex')
    expect(saved.files).toEqual([
      { path: 'runtime/bin/node', size: signedNodeBytes.length, sha256: expectedNodeSha, mode: 0o755 },
      { path: 'app/dist/cli.js', size: cliBytes.length, sha256: originalCliSha, mode: 0o755 },
    ])
  })
})
