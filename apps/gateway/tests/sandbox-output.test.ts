import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { LinuxSandboxInterpreterPool } from '../src/infrastructure/sandbox/interpreter-pool.js'

/** 仅交付模拟响应帧，不启动解释器、不读写文件或数据库。 */
function fixture() {
  const limits = { maxConcurrentExecutions: 1, maxResidentInterpreters: 1, scriptTimeoutMs: 1_000, maxLifetimeMs: 60_000 }
  const capabilities = { assertAvailable: vi.fn(), getEffectiveLimits: () => limits }
  const files = { prepareMessageFilesDirectory: vi.fn(() => '/message-files'), stageSandboxOutputFile: vi.fn(),
    prepareInputFilesDirectory: vi.fn(async () => ({ directory: '/inputs-files', managed: new Set<string>() })),
    discardStagedFiles: vi.fn().mockResolvedValue(undefined) }
  const pool = new LinuxSandboxInterpreterPool('', capabilities as never, files as never)
  const runScriptFrame = vi.fn()
  const spawnInterpreter = vi.fn(async () => ({ generation: 'test', createdAt: Date.now(), key: 'main:s' }))
  const signalProcessGroup = vi.fn((_entry: unknown, _signal: string) => true)
  const destroyEntry = vi.fn(async (entry: { key: string }, _reason: string, _notify: boolean) => {
    const resident = (pool as unknown as { interpreters: Map<string, unknown> }).interpreters
    if (resident.get(entry.key) === entry) resident.delete(entry.key)
  })
  Object.assign(pool, { spawnInterpreter, runScriptFrame, signalProcessGroup, destroyEntry })
  const deliver = (outputs: { byteSize: number }[], outputLimitExceeded = false, mcpEnabled = true) => {
    runScriptFrame.mockResolvedValueOnce({ type: 'result', status: 'succeeded', gen: 'test', toolCallId: 'tc', outputs, outputLimitExceeded })
    return pool.executePython({ agentId: 'main', sessionId: 's', runId: 'r', toolCallId: 'tc', code: 'pass',
      maxOutputBytes: 512, timeoutMs: 1000, mcpEnabled, signal: new AbortController().signal })
  }
  return { pool, deliver, files, spawnInterpreter, signalProcessGroup, destroyEntry }
}

describe('沙盒产物单次交付保护', () => {
  it('首次启动和已有解释器继续执行前均同步会话附件', async () => {
    const { pool, deliver, files, spawnInterpreter, signalProcessGroup } = fixture()
    try {
      await deliver([])
      await deliver([])
      expect(spawnInterpreter).toHaveBeenCalledExactlyOnceWith('main', 's', '/message-files', '/inputs-files')
      expect(files.prepareMessageFilesDirectory).toHaveBeenCalledTimes(2)
      expect(files.prepareMessageFilesDirectory).toHaveBeenLastCalledWith({ id: 's', agentId: 'main' })
      const resume = signalProcessGroup.mock.invocationCallOrder[1]!
      expect(files.prepareMessageFilesDirectory.mock.invocationCallOrder[1]!).toBeLessThan(resume)
      expect(files.prepareInputFilesDirectory.mock.invocationCallOrder[1]!).toBeLessThan(resume)
    } finally { await pool.stop() }
  })

  it('只新增受管输入时复用解释器，撤销时在执行前销毁旧解释器及已打开文件', async () => {
    const { pool, deliver, files, spawnInterpreter, destroyEntry, signalProcessGroup } = fixture()
    try {
      files.prepareInputFilesDirectory.mockResolvedValueOnce({ directory: '/inputs-files', managed: new Set(['one']) })
        .mockResolvedValueOnce({ directory: '/inputs-files', managed: new Set(['one', 'two']) })
      await deliver([])
      await deliver([])
      expect(spawnInterpreter).toHaveBeenCalledTimes(1)
      expect(destroyEntry).not.toHaveBeenCalled()
      const result = await deliver([], false, false)
      expect(result.resetNotice?.reason).toBe('inputs_revoked')
      expect(destroyEntry).toHaveBeenCalledWith(expect.anything(), 'inputs_revoked', false)
      expect(spawnInterpreter).toHaveBeenCalledTimes(2)
      expect(destroyEntry.mock.invocationCallOrder[0]!).toBeLessThan(spawnInterpreter.mock.invocationCallOrder[1]!)
      expect(signalProcessGroup.mock.calls.filter((args) => args[1] === 'SIGCONT')).toHaveLength(1)
    } finally { await pool.stop() }
  })

  it('宿主在暂存前核对 Worker 超限标记、件数、单件和合计，不能只提交前几件', async () => {
    const { pool, deliver, files } = fixture()
    const max = 50 * 1024 * 1024
    try {
      await expect(deliver([], true)).rejects.toMatchObject({ code: 'SANDBOX_QUOTA_EXCEEDED' })
      for (const sizes of [Array<number>(21).fill(1), [max + 1], [max, max, 1]]) {
        await expect(deliver(sizes.map((byteSize) => ({ byteSize })))).rejects.toMatchObject({ code: 'SANDBOX_QUOTA_EXCEEDED' })
      }
      expect(files.stageSandboxOutputFile).not.toHaveBeenCalled()
      expect(pool.isSessionActive('s')).toBe(false)
    } finally { await pool.stop() }
  })

  it('恰好 20 件可交付，后续批次中途磁盘耗尽只丢弃本批已暂存的文件', async () => {
    const { pool, deliver, files } = fixture()
    const output = { fileName: 'report.txt', mimeType: 'text/plain', byteSize: 1, base64: 'YQ==', sha256: createHash('sha256').update('a').digest('hex') }
    try {
      files.stageSandboxOutputFile.mockImplementation(async () => ({ fileId: 'fil_' + crypto.randomUUID() }))
      expect((await deliver(Array(20).fill(output))).stagedFiles).toHaveLength(20)
      files.stageSandboxOutputFile.mockResolvedValueOnce({ fileId: 'new' })
        .mockRejectedValueOnce(Object.assign(new Error('磁盘不足'), { code: 'ATTACHMENT_STORAGE_FULL' }))
      await expect(deliver([output, output])).rejects.toMatchObject({ code: 'ATTACHMENT_STORAGE_FULL' })
      expect(files.discardStagedFiles).toHaveBeenCalledExactlyOnceWith({ id: 's', agentId: 'main' }, ['new'])
      expect((await deliver([output])).stagedFiles).toHaveLength(1)
    } finally { await pool.stop() }
  })
})
