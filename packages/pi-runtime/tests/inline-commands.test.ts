import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  ATTACHMENT_DOCUMENT_TOOL_NAME, buildKeikoSessionKey, DEFAULT_AGENT_LIMITS, SKILL_RULES_VERSION,
  type AgentConfig, type ChatAttachment, type ImageAttachment, type Run,
  type RunAccessPolicySnapshot, type RunExecutionConfig, type Session, type SessionInputRecord, type SkillCatalogPort, type SkillCatalogSnapshot, type SkillLoadedEventData,
} from '@keiko/protocol'
import { PiTaskRuntime } from '../src/task-runtime.js'

const timestamp = '2026-12-25T00:00:00.000Z'
const sessionKey = buildKeikoSessionKey('main', 'inline-commands')
const input = '排查 /plan 登录 /skill:b 失败 /skill:a /skill:b'
const commandSpans = [{ start: 3, end: 8 }, { start: 12, end: 20 }, { start: 24, end: 32 }, { start: 33, end: 41 }]
const references = [{ id: 'ref-1', content: '引用一次' }]
const execution = { version: 1, baseSessionKey: sessionKey, runtimeKey: sessionKey, origin: { kind: 'local' } } as const

function harness(contents: Record<string, string> = { a: '入口 A', b: '入口 B' }, explicitOnly = true, supportsTools = true, executionMode: 'host' | 'sandbox' = 'host') {
  const session = { id: 's', agentId: 'main', sessionKey, projectId: null, modelId: 'model', mode: 'normal', executionMode } as Session
  const run: Run = { id: 'r', sessionId: session.id, agentId: session.agentId, status: 'running', modelTurns: 0, input, commandSpans,
    references, execution, createdAt: timestamp, updatedAt: timestamp, result: null, errorReason: null }
  const snapshot: SkillCatalogSnapshot = { version: 1, rulesVersion: SKILL_RULES_VERSION, catalogDigest: 'catalog', diagnostics: [],
    entries: Object.keys(contents).map((name) => ({ name, entry: 'SKILL.md', description: name, bundleId: `bundle-${name}`, source: 'builtin', explicitOnly })) }
  const readEntry = vi.fn<NonNullable<ConstructorParameters<typeof PiTaskRuntime>[8]>['readEntry']>(async (_snapshot, name) => {
    if (!Object.hasOwn(contents, name)) throw Object.assign(new Error(`没有 ${name}`), { code: 'SKILL_NOT_FOUND' })
    return { name, source: 'builtin', bundleId: `bundle-${name}`, root: `/bundle/${name}`, content: contents[name]! }
  })
  const prepare = vi.fn<SkillCatalogPort['prepare']>(async (_context, options) => ({ ...snapshot, requestedSkills: options?.requestedSkills }))
  const readInput = vi.fn(async () => ({ data: 'AA==', mimeType: 'image/png' }))
  const image = { kind: 'image', id: 'img_00000000-0000-4000-8000-000000000001', mimeType: 'image/png' } as ImageAttachment
  let queued: Partial<SessionInputRecord> = { input, commandSpans, references, attachmentIds: [image.id] }
  let attachments: ChatAttachment[] = [image]
  const resolve = vi.fn(async () => attachments)
  const inputs = {
    claimSteer: vi.fn(async (_runId: string, inputRef: string) => ({ inputRef, record: queued })),
    release: vi.fn(async () => undefined), get: vi.fn(async () => queued),
  }
  const store = { getRun: vi.fn(async () => run), getSession: vi.fn(async () => session), assertSessionUsable: vi.fn(async () => undefined),
    getSessionMessageIndex: vi.fn(async () => ({ toolNames: [] })),
    appendSkillLoadedOnce: vi.fn(async (_runId: string, _event: SkillLoadedEventData, _timestamp: string) => true),
    saveMessageAtomic: vi.fn(async () => undefined) }
  type RuntimeArgs = ConstructorParameters<typeof PiTaskRuntime>
  const runtime = new PiTaskRuntime(store as unknown as RuntimeArgs[0], {
    get: (name: string) => ['attachment_read', ATTACHMENT_DOCUMENT_TOOL_NAME].includes(name) ? {} : undefined,
    hasSessionFileReader: () => false,
    snapshotExtensions: async () => [], getVersions: () => ({}), getNames: () => [],
  } as unknown as RuntimeArgs[1], { getExcludedRoots: () => [] } as unknown as RuntimeArgs[2], {} as RuntimeArgs[3],
  {} as RuntimeArgs[4], { hasModel: () => true, getModelConfigFingerprint: () => 'model-fingerprint', getContextWindow: () => 2048,
    resolve: async () => ({ supportsTools, model: { id: 'model', reasoning: false, input: ['text'] } }) } as unknown as RuntimeArgs[5], undefined,
  { inputs, sandboxCapabilities: { assertAvailable: vi.fn() }, attachments: { resolve, readInput } } as unknown as RuntimeArgs[7],
  { prepare, readEntry, resolve: async () => [], emptySnapshot: () => ({ ...snapshot, entries: [] }) } as unknown as RuntimeArgs[8])
  const internals = runtime as unknown as {
    prepareConfigurationSnapshot: (run: Run, session: Session, agent: AgentConfig, limits: RunExecutionConfig['limits'],
      controller: AbortController, access: RunAccessPolicySnapshot) => Promise<{ config: RunExecutionConfig; explicitSkillBlocks?: readonly string[] }>
    resolvePromptInput: (run: Run) => Promise<string>
    projectExplicitSkillLoaded: (run: Run) => Promise<void>
    projectEvent: (run: Run, event: unknown, active: unknown, turn: number) => Promise<void>
    active: Map<string, unknown>
    executionConfigurations: Map<string, { config: RunExecutionConfig; explicitSkillBlocks?: readonly string[] }>
  }
  const getBranch = vi.fn<() => unknown[]>(() => [])
  const sendCustomMessage = vi.fn<(message: unknown, options: unknown) => Promise<void>>(async () => undefined)
  const active = { token: 'run', acceptingInputs: true, controller: new AbortController(), inputSubmissions: new Set(),
    session: { isStreaming: true, model: { input: ['text', 'image'] }, sessionManager: { getBranch }, sendCustomMessage } }
  internals.active.set(run.id, active)
  const configure = async (source: Run = run) => {
    const candidate = await internals.prepareConfigurationSnapshot(source, session, { id: 'main', modelId: 'model', executionMode } as AgentConfig,
      DEFAULT_AGENT_LIMITS, new AbortController(), { revision: 1, policy: { version: 1, mode: 'auto', rulesVersion: '1' } })
    internals.executionConfigurations.set(run.id, candidate)
    return candidate.config
  }
  return { runtime, internals, run, snapshot, configure, prepare, readEntry, store, inputs, readInput, getBranch,
    image, active, sendCustomMessage, resolve, setAttachments: (items: ChatAttachment[]) => { attachments = items },
    setQueued: (record: Partial<SessionInputRecord>) => { queued = { ...queued, ...record } } }
}

const block = (name: string, body: string) => `<keiko-skill name="${name}" source="builtin" bundle="bundle-${name}" base="/bundle/${name}">\n${body}\n</keiko-skill>`

describe('任务执行的行内命令', () => {
  it('创建请求仅改变引用位置也不能复用幂等键，完全相同的重试只受理一次', async () => {
    const h = harness()
    const handle = { runId: h.run.id, sessionId: h.run.sessionId, status: h.run.status }
    const create = vi.spyOn(h.runtime as unknown as { createRun: () => Promise<typeof handle> }, 'createRun').mockResolvedValue(handle)
    const submit = (offset: number) => h.runtime.start({ sessionId: h.run.sessionId, input, commandSpans,
      references: [{ ...references[0]!, offset }], idempotencyKey: 'same-input', execution })
    await expect(submit(3)).resolves.toMatchObject(handle)
    await expect(submit(3)).resolves.toMatchObject(handle)
    await expect(submit(8)).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    expect(create).toHaveBeenCalledTimes(1)
  })

  it('直发回执在重启后的模型与附件准备前核实，换序不共用首次摘要', async () => {
    const first = harness()
    const second = harness()
    const attachmentIds = ['fil_' + crypto.randomUUID(), first.image.id]
    const submit = { sessionId: first.run.sessionId, input: '/plan', attachmentIds, execution, idempotencyKey: 'mixed' }
    const lookup = vi.fn(async (_session: string, _receipt: { keyHash: string; requestHash: string }) => first.run)
    Object.assign(first.store, { findRunSubmission: lookup })
    Object.assign(second.store, { findRunSubmission: lookup })
    await expect(first.runtime.start(submit)).resolves.toMatchObject({ runId: first.run.id })
    await expect(second.runtime.start(submit)).resolves.toMatchObject({ runId: first.run.id })
    expect(lookup.mock.calls[0]).toEqual(lookup.mock.calls[1])
    await expect(second.runtime.start({ ...submit, attachmentIds: [...attachmentIds].reverse() }))
      .rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' })
    expect(second.prepare).not.toHaveBeenCalled()
  })

  it('非视觉模型可直接处理带文件的 /plan，未声明工具调用的模型不能接收文件', async () => {
    const file = { id: 'fil_' + crypto.randomUUID(), kind: 'file' as const, mimeType: 'text/plain', fileName: 'log', byteSize: 1, sha256: 'a'.repeat(64) }
    const h = harness({})
    const task = { ...h.run, input: '/plan', commandSpans: undefined, references: [], attachments: [file] }
    const config = await h.configure(task)
    expect(config.sessionMode).toBe('plan')
    expect(config.resourceAccess.enabledTools).toContain('attachment_read')
    expect(await h.internals.resolvePromptInput(task)).toContain(file.id)
    const noTools = harness({}, true, false)
    await expect(noTools.configure(task)).rejects.toMatchObject({ code: 'ATTACHMENT_READ_UNAVAILABLE' })
    expect((await noTools.configure({ ...task, input: '仅文字', attachments: [] })).resourceAccess.enabledTools).not.toContain('attachment_read')
  })

  it.each(['host', 'sandbox'] as const)('%s 首次和引导只需共用文档工具，不依赖 Python 或视觉', async (mode) => {
    const doc = { id: 'fil_' + crypto.randomUUID(), kind: 'file', documentFormat: 'pdf', mimeType: 'application/pdf',
      fileName: '资料.pdf', byteSize: 1024, sha256: 'a'.repeat(64) } as const
    const h = harness({}, true, true, mode)
    const task = { ...h.run, input: '', commandSpans: undefined, references: [], attachments: [doc] }
    const config = await h.configure(task)
    expect(config.resourceAccess.enabledTools).toContain(ATTACHMENT_DOCUMENT_TOOL_NAME)
    expect(config.resourceAccess.enabledTools).not.toContain('sandbox_python')
    expect(await h.internals.resolvePromptInput(task)).toContain(doc.id)
    h.setAttachments([doc])
    h.setQueued({ input: '', revision: 3, attachmentIds: [doc.id], commandSpans: [], references: [] })
    await h.runtime.steer(h.run.id, '7', 2)
    expect(h.resolve).toHaveBeenCalledExactlyOnceWith(h.run.sessionId, [doc.id], true,
      { kind: 'queued', inputRef: '7', revision: 3, steerRunId: h.run.id })
    expect(h.sendCustomMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ content: [
      { type: 'text', text: expect.stringContaining(ATTACHMENT_DOCUMENT_TOOL_NAME) },
    ] }), { deliverAs: 'steer' })
    config.resourceAccess.toolPolicy[ATTACHMENT_DOCUMENT_TOOL_NAME] = 'deny'
    await expect(h.runtime.steer(h.run.id, '8', 2)).rejects.toMatchObject({ code: 'ATTACHMENT_READ_UNAVAILABLE' })
    expect(h.inputs.release).toHaveBeenCalledExactlyOnceWith(h.run.id, '8', 'ATTACHMENT_READ_UNAVAILABLE')
    const withoutTools = harness({}, true, false, mode)
    await expect(withoutTools.configure(task)).rejects.toMatchObject({ code: 'ATTACHMENT_READ_UNAVAILABLE' })
  })

  it('首轮给出技能读取与公开进度指引，但不预读未显式选择的技能', async () => {
    const body = '技能入口的完整正文'
    const h = harness({ 'karpathy-guidelines': body }, false)
    const config = await h.configure({ ...h.run, input: '安装打开后白屏了', commandSpans: undefined })
    expect(config.skills?.entries).toMatchObject([{ name: 'karpathy-guidelines', explicitOnly: false }])
    expect(config.systemPrompt).toContain('read the complete SKILL.md from the current Run bundle in your first tool step')
    expect(config.systemPrompt).toContain('wait for the full entry before starting any work that depends on it')
    expect(config.systemPrompt).toContain('do not re-read entries already received in full')
    expect(config.systemPrompt).toContain('one short sentence in your public reply')
    expect(config.systemPrompt).toContain('For simple questions or quick checks, skip the preamble')
    expect(config.systemPrompt).not.toContain(body)
    expect(h.readEntry).not.toHaveBeenCalled()
  })

  it('无技能时仍提供公开进度指引，独立压缩不追加两个指引', async () => {
    const h = harness({})
    const run = { ...h.run, input: '调查白屏', commandSpans: undefined, references: undefined }
    const ordinary = await h.configure(run)
    expect(ordinary.systemPrompt).toContain('one short sentence in your public reply')
    expect(ordinary.systemPrompt).not.toContain('read the complete SKILL.md')
    const compact = await h.configure({ ...run, input: '/compact' })
    expect(compact.systemPrompt).not.toContain('one short sentence in your public reply')
    expect(compact.systemPrompt).not.toContain('read the complete SKILL.md')
    expect(h.prepare).toHaveBeenCalledTimes(1)
  })

  it('一次装配两个入口，重复标签只加载一次，正式输入不变', async () => {
    const h = harness()
    expect(await h.configure()).toMatchObject({ sessionMode: 'plan', skills: { requestedSkills: ['b', 'a'] } })
    expect(h.prepare).toHaveBeenCalledTimes(1)
    const prompt = await h.internals.resolvePromptInput(h.run)
    const parts = prompt.split('\n\n')
    expect(parts.slice(0, 3)).toEqual([block('b', '入口 B'), block('a', '入口 A'), '排查 登录 失败 '])
    expect(parts[3]).toContain(JSON.stringify(references))
    expect(prompt.match(/引用一次/g)).toHaveLength(1)
    expect(h.readEntry.mock.calls.map(([, name]) => name)).toEqual(['b', 'a'])
    expect(h.run).toMatchObject({ input, commandSpans })
  })

  it('成功提交完整模型输入才投影加载事实，显式继续仍匹配原始输入', async () => {
    const h = harness()
    await h.configure()
    const text = await h.internals.resolvePromptInput(h.run)
    const marker = { type: 'custom', customType: 'keiko.run', data: { runId: h.run.id } }
    const data = 'AA=='
    const run = { ...h.run, attachments: [{ ...h.image, sha256: createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex') }] }
    const user = (text: string, images: unknown[] = []) => ({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }, ...images] } })
    h.getBranch.mockReturnValueOnce([marker, user('旧资源展开不匹配')]).mockReturnValueOnce([marker, user(text)])
      .mockReturnValue([marker, user(text, [{ type: 'image', mimeType: 'image/png', data }]), marker])
    await h.internals.projectExplicitSkillLoaded(run)
    await h.internals.projectExplicitSkillLoaded(run)
    expect(h.store.appendSkillLoadedOnce).not.toHaveBeenCalled()
    await h.internals.projectExplicitSkillLoaded(run)
    expect(h.store.appendSkillLoadedOnce.mock.calls).toMatchObject([
      [h.run.id, { name: 'b', trigger: 'explicit' }, expect.any(String)],
      [h.run.id, { name: 'a', trigger: 'explicit' }, expect.any(String)],
    ])
  })

  it.each<[Record<string, string>, string]>([
    [{ b: '入口 B' }, 'SKILL_NOT_FOUND'],
    [{ a: 'a'.repeat(40 * 1024), b: 'b'.repeat(40 * 1024) }, 'SKILL_CATALOG_TOO_LARGE'],
  ])('缺项或整体超限不能准入部分技能', async (contents, code) => {
    const h = harness(contents)
    await expect(h.configure()).rejects.toMatchObject({ code })
    expect(h.internals.executionConfigurations.size).toBe(0)
  })

  it('引导使用自己的范围，附件和引用只投递一次；后续引导缺项退回队列', async () => {
    const h = harness()
    await h.configure()
    const input = '补充 /skill:a /skill:b'
    const commandSpans = [{ start: 3, end: 11 }, { start: 12, end: 20 }]
    const positioned = [{ ...references[0]!, comment: '/new 只是批注', offset: 3 }]
    h.setQueued({ input, commandSpans, references: positioned })
    await h.runtime.steer(h.run.id, '7', 2)
    expect(h.readInput).toHaveBeenCalledTimes(1)
    const [message, options] = h.sendCustomMessage.mock.calls[0]!
    expect(options).toEqual({ deliverAs: 'steer' })
    expect(message).toMatchObject({ content: [
      { type: 'text', text: expect.stringMatching(/^<keiko-skill name="a"[\s\S]*<keiko-skill name="b"/) },
      { type: 'image', data: 'AA==', mimeType: 'image/png' },
    ] })
    const { content } = message as { content: Array<{ text?: string }> }
    expect(content[0]?.text?.match(/引用一次/g)).toHaveLength(1)
    expect(content[0]?.text).toContain('/new 只是批注')
    expect(content[0]?.text).not.toContain('"offset"')
    await h.internals.projectEvent(h.run, { type: 'message_end', message: { role: 'custom', ...(message as object) } }, h.active, 1)
    expect(h.store.saveMessageAtomic).toHaveBeenCalledWith(expect.objectContaining({ content: input, commandSpans, attachments: [h.image], references: positioned }), expect.any(Object))
    const unknown = '补充 /skill:missing'
    h.setQueued({ input: unknown, commandSpans: [{ start: 3, end: unknown.length }] })
    await expect(h.runtime.steer(h.run.id, '8', 2)).rejects.toMatchObject({ code: 'SKILL_NOT_FOUND' })
    expect(h.inputs.release).toHaveBeenCalledWith(h.run.id, '8', 'SKILL_NOT_FOUND')
    expect(h.sendCustomMessage).toHaveBeenCalledTimes(1)
  })
})
