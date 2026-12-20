import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChannelAdapter, ChannelAdapterStatus, ChannelBinding, ChannelIdentityVerifier, ChannelInboundConsumer, ChannelInboundMessage } from '@keiko/protocol'
import type { UpdateWecomChannelConfigurationInput } from '@keiko/protocol/gateway'
import { validateExtensionOperation } from '../../../packages/protocol/src/extension/operation-validation.js'
import { ChannelManager } from '../src/channels/channel-manager.js'
import { ChannelConfigurationService } from '../src/infrastructure/channel-configuration-service.js'
import { ChannelCredentialStore } from '../src/infrastructure/channel-credential-store.js'
import { SettingsManager } from '../src/infrastructure/settings-manager.js'

const roots: string[] = []
const oldId = 'account-a'
const oldBot = 'bot-old'
const newBot = 'bot-new'

class TestAdapter implements ChannelAdapter {
  readonly channelType = 'wecom'
  private status: ChannelAdapterStatus['status'] = 'stopped'
  inbound?: ChannelInboundConsumer
  activationCount = 0
  startCount = 0
  stopCount = 0
  stopError?: Error
  beforeStop?: () => void
  probe?: () => Promise<void>

  constructor(readonly accountId: string, private readonly botId: string) {}

  getStatus(): ChannelAdapterStatus { return { status: this.status } }
  async prepare(verify: ChannelIdentityVerifier): Promise<void> {
    await this.probe?.()
    await this.authenticate(verify)
  }
  activate(inbound: ChannelInboundConsumer): void { this.activationCount++; this.inbound = inbound }
  async start(inbound: ChannelInboundConsumer, verify: ChannelIdentityVerifier): Promise<void> {
    this.startCount++
    this.inbound = inbound
    await this.authenticate(verify)
  }
  async authenticate(verify: ChannelIdentityVerifier): Promise<void> {
    await verify({ channelType: 'wecom', accountId: this.accountId, providerAccountId: this.botId })
    this.status = 'connected'
  }
  disconnect(): void { this.status = 'reconnecting' }
  async beginDrain(): Promise<void> {}
  async stop(): Promise<void> {
    this.stopCount++
    this.beforeStop?.()
    if (this.stopError) throw this.stopError
    this.status = 'stopped'
  }
  async deliver() { return { success: true, mode: 'active' as const } }
}

function inbound(accountId: string): ChannelInboundMessage {
  return { kind: 'input', channelType: 'wecom', accountId, externalMessageId: 'ext-a',
    peer: { kind: 'direct', id: 'user-a' }, senderId: 'user-a', input: 'hello' }
}

async function fixture(recordedAccountIds: string[] = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-switch-bot-test-'))
  roots.push(root)
  const settings = new SettingsManager(path.join(root, 'keiko.json'))
  const credentials = new ChannelCredentialStore(path.join(root, 'config', 'channel-credentials.json'))
  const bindings: ChannelBinding[] = [{ agentId: 'main', match: { channel: 'wecom', accountId: oldId } }]
  const oldAccount = { enabled: true, botId: oldBot, dmPolicy: 'open' as const }
  settings.saveSettings({ channels: { wecom: { enabled: true, accounts: { [oldId]: oldAccount } } }, bindings })
  credentials.set('wecom', oldId, 'old-secret', oldBot)
  const old = new TestAdapter(oldId, oldBot)
  const acceptInbound = vi.fn<ChannelInboundConsumer>().mockResolvedValue({ retainReplyContext: true })
  const router = { resolve: () => { throw new Error('unused') } }
  const agents = { has: (id: string) => id === 'main' }
  const syncRegistry = vi.fn()
  const messages = {
    listRecordedAccounts: async () => recordedAccountIds.map((accountId) => ({ channelType: 'wecom', accountId })),
    assertChannelAccountAvailable: vi.fn(),
    listChannelAccounts: async () => [], syncChannelAccountRegistry: syncRegistry,
    getAccountStatistics: async () => ({ queuedCount: 0, startingCount: 0, pendingDeliveryCount: 0 }),
  }
  const manager = new ChannelManager(messages as never, credentials, agents as never, {
    installAccountAdmission: vi.fn(), updateRouter: vi.fn(), acceptInbound,
    coordinateAccount: async (_channel: string, _account: string, operation: () => Promise<unknown>) => operation(),
  } as never, { channels: settings.loadSettings().channels, bindings, adapters: [old] })
  let next: TestAdapter | undefined
  let configureNext: (candidate: TestAdapter) => void = () => undefined
  const service = new ChannelConfigurationService(settings, credentials, agents as never, messages, async (saved, reconnect, before, candidate) => {
    const adapters = Object.entries(saved.configuration.accounts).map(([id, value]) => {
      const adapter = new TestAdapter(id, value.botId!)
      if (id !== oldId) { next = adapter; configureNext(adapter) }
      return adapter
    })
    const appliedBindings = saved.bindings.map(({ agentId, match, session }) => ({ agentId, match,
      ...(session?.dmScope ? { session: { dmScope: session.dmScope } } : {}) }))
    await manager.applyConfiguration({ channels: { wecom: saved.configuration }, bindings: appliedBindings, adapters }, router, reconnect, before, candidate)
  })
  const input: UpdateWecomChannelConfigurationInput = {
    expectedRevision: settings.revision(), configuration: { enabled: true, accounts: { [oldId]: { ...oldAccount, botId: newBot } } },
    bindings, replacement: { accountId: oldId, secret: 'new-secret' },
  }
  await manager.start()
  return { settings, credentials, old, manager, service, acceptInbound, syncRegistry, input, candidate: () => next!,
    configure: (operation: (candidate: TestAdapter) => void) => { configureNext = operation } }
}

afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }) })

describe('企业微信候选认证与账号替换', () => {
  it('清理期间允许单独保存其他账号，冻结已停用账号、原路由及凭据', async () => {
    const fx = await fixture()
    try {
      const disabled = { enabled: false, botId: oldBot }
      const other = { enabled: true, botId: 'bot-b' }
      const originalRoute = { agentId: 'MAIN', match: { channel: 'wecom', accountId: oldId } }
      const otherRoute = { agentId: 'main', match: { channel: 'wecom', accountId: 'other' } }
      fx.settings.saveSettings({ channels: { wecom: { enabled: true, accounts: { [oldId]: disabled, other } } },
        bindings: [originalRoute, otherRoute] })
      fx.service.installDeletionAdmission((id) => id === oldId)
      const saved = await fx.service.updateWecomConfiguration({ expectedRevision: fx.settings.revision(),
        configuration: { enabled: true, accounts: {
          [oldId]: { botId: oldBot, enabled: false }, other: { ...other, welcomeMessage: '欢迎' },
        } }, bindings: [{ match: originalRoute.match, agentId: 'MAIN' }, otherRoute] })
      expect(saved.applyErrorCode).toBeUndefined()
      expect(saved.configuration.accounts.other?.welcomeMessage).toBe('欢迎')
      expect(JSON.stringify(saved.configuration.accounts[oldId])).toBe(JSON.stringify(disabled))
      expect(JSON.stringify(saved.bindings[0])).toBe(JSON.stringify(originalRoute))

      const { configuration, bindings, settingsRevision: expectedRevision } = saved
      const update = (accounts: typeof configuration.accounts, routes = bindings) => fx.service.updateWecomConfiguration({
        expectedRevision, configuration: { ...configuration, accounts }, bindings: routes,
      })
      const busy = { code: 'CHANNEL_ACCOUNT_BUSY' }
      await expect(update({ other }, [otherRoute])).rejects.toMatchObject(busy)
      await expect(update(configuration.accounts, [otherRoute])).rejects.toMatchObject(busy)
      await expect(update({ ...configuration.accounts, [oldId]: { ...disabled, enabled: true } })).rejects.toMatchObject(busy)
      await expect(update({ ...configuration.accounts, [oldId]: { ...disabled, welcomeMessage: '变更' } })).rejects.toMatchObject(busy)
      await expect(fx.service.updateWecomCredential(oldId, { expectedRevision, secret: null })).rejects.toMatchObject(busy)
      expect(fx.credentials.read('wecom', oldId)).toBe('old-secret')
      expect(fx.settings.revision()).toBe(expectedRevision)
    } finally { await fx.manager.stop() }
  })

  it('换号前和候选认证后都检查删除任务占用的原账号', async () => {
    const fx = await fixture()
    let blocked = true
    fx.service.installDeletionAdmission((id) => blocked && id === oldId)
    try {
      await expect(fx.service.updateWecomConfiguration(fx.input)).rejects.toMatchObject({ code: 'CHANNEL_ACCOUNT_BUSY' })
      expect(fx.candidate()).toBeUndefined()

      blocked = false
      fx.configure((candidate) => { candidate.probe = async () => { blocked = true } })
      await expect(fx.service.updateWecomConfiguration(fx.input)).rejects.toMatchObject({ code: 'CHANNEL_ACCOUNT_BUSY' })
      expect(fx.candidate().stopCount).toBe(1)
      expect(fx.old.stopCount).toBe(0)
      expect(fx.settings.revision()).toBe(fx.input.expectedRevision)
      expect(fx.credentials.has('wecom', fx.candidate().accountId)).toBe(false)
    } finally { await fx.manager.stop() }
  })

  it('拒绝停用账号的占位 Bot ID，凭据写入失败时其他账号仍可读取', async () => {
    const fx = await fixture()
    try {
      const { configuration, bindings, settingsRevision } = fx.service.getWecomConfiguration()
      const accounts = { ...configuration.accounts, pending: { enabled: false, botId: '...' } }
      await expect(fx.service.updateWecomConfiguration({ expectedRevision: settingsRevision,
        configuration: { ...configuration, accounts }, bindings })).rejects.toMatchObject({ code: 'CHANNEL_CONFIG_INVALID' })
      expect(fx.settings.revision()).toBe(settingsRevision)
      expect(() => fx.credentials.bindWecomAccount('pending', '...')).toThrow()
      expect(() => fx.credentials.set('wecom', 'pending', 'valid-secret', '...')).toThrow()
      expect(fx.credentials.read('wecom', oldId)).toBe('old-secret')
      expect(fx.credentials.has('wecom', 'pending')).toBe(false)
    } finally { await fx.manager.stop() }
  })

  it('扩展管理入口接受换号请求，且只允许预期的凭据字段', async () => {
    const fx = await fixture()
    expect(() => validateExtensionOperation('channels.wecom.updateConfiguration', 'input', [fx.input])).not.toThrow()
    expect(() => validateExtensionOperation('channels.wecom.updateConfiguration', 'input', [{
      ...fx.input, replacement: { ...fx.input.replacement, endpoint: 'wss://unexpected.example' },
    }])).toThrow()
    await fx.manager.stop()
  })

  it('探测期间旧连接仍可接收；认证或保存失败关闭候选而不切换', async () => {
    const fx = await fixture()
    let rejectProbe!: (error: Error) => void
    fx.configure((candidate) => { candidate.probe = () => new Promise((_, reject) => { rejectProbe = reject }) })
    const changing = fx.service.updateWecomConfiguration(fx.input)
    await vi.waitFor(() => expect(rejectProbe).toBeTypeOf('function'))
    expect(fx.candidate().inbound).toBeUndefined()
    await expect(fx.old.inbound!(inbound(oldId))).resolves.toMatchObject({ retainReplyContext: true })
    const rejected = expect(changing).rejects.toThrow('候选认证失败')
    rejectProbe(new Error('候选认证失败'))
    await rejected
    expect(fx.candidate().stopCount).toBe(1)
    expect(fx.settings.revision()).toBe(fx.input.expectedRevision)

    fx.configure(() => undefined)
    vi.spyOn(fx.settings, 'saveSettings').mockImplementationOnce(() => { throw new Error('保存失败') })
    await expect(fx.service.updateWecomConfiguration(fx.input)).rejects.toThrow('保存失败')
    expect(fx.candidate().stopCount).toBe(1)
    expect(fx.credentials.read('wecom', fx.candidate().accountId)).toBeUndefined()
    expect(fx.old.stopCount).toBe(0)
    await expect(fx.old.inbound!(inbound(oldId))).resolves.toMatchObject({ retainReplyContext: true })
    await fx.manager.stop()
  })

  it('提交后旧连接退出失败时持续关闭两侧准入，重试应用后只开放新账号', async () => {
    const fx = await fixture()
    fx.old.stopError = new Error('旧连接未退出')
    const saved = await fx.service.updateWecomConfiguration(fx.input)
    const newId = fx.candidate().accountId
    expect(saved).toMatchObject({ applyErrorCode: 'CHANNEL_CONFIG_APPLY_FAILED', configuration: { accounts: { [newId]: { botId: newBot } } } })
    expect(saved.configuration.accounts[oldId]).toBeUndefined()
    expect(saved.bindings[0]?.match.accountId).toBe(newId)
    expect(fx.syncRegistry).toHaveBeenCalledWith(expect.objectContaining({ configured: [{ channelType: 'wecom', accountId: newId, status: 'active' }] }))
    expect(fx.candidate().activationCount).toBe(0)
    expect(fx.manager.isAccountAdmissionOpen('wecom', newId)).toBe(false)
    await expect(fx.old.inbound!(inbound(oldId))).rejects.toMatchObject({ code: 'CHANNEL_AUTH_FAILED' })
    expect(await fx.manager.executeDeliveryTask('wecom', oldId, vi.fn())).toBe(false)

    fx.old.stopError = undefined
    const applied = await fx.service.updateWecomConfiguration({ expectedRevision: saved.settingsRevision,
      configuration: saved.configuration, bindings: saved.bindings })
    expect(applied.applyErrorCode).toBeUndefined()
    await expect(fx.old.inbound!(inbound(oldId))).rejects.toMatchObject({ code: 'CHANNEL_AUTH_FAILED' })
    await expect(fx.candidate().inbound!(inbound(newId))).resolves.toMatchObject({ retainReplyContext: true })
    await fx.manager.stop()
  })

  it('提交后候选断线时按新身份重新认证，也拒绝旧连接和错误账号的帧', async () => {
    const fx = await fixture()
    fx.old.beforeStop = () => fx.candidate().disconnect()
    const saved = await fx.service.updateWecomConfiguration(fx.input)
    const next = fx.candidate()
    expect(saved.applyErrorCode).toBeUndefined()
    expect(next.activationCount).toBe(0)
    expect(next.startCount).toBe(1)
    await expect(fx.old.inbound!(inbound(oldId))).rejects.toMatchObject({ code: 'CHANNEL_AUTH_FAILED' })
    await expect(next.inbound!(inbound(oldId))).rejects.toMatchObject({ code: 'CHANNEL_AUTH_FAILED' })
    await expect(next.inbound!(inbound(next.accountId), () => false)).rejects.toMatchObject({ code: 'CHANNEL_AUTH_FAILED' })
    await expect(next.inbound!(inbound(next.accountId))).resolves.toMatchObject({ retainReplyContext: true })
    expect(fx.credentials.read('wecom', next.accountId)).toBe('new-secret')
    await fx.manager.stop()
  })

  it('其他账号的收件不影响新账号首次保存 Secret', async () => {
    const fx = await fixture(['another-account'])
    try {
      fs.unlinkSync(fx.credentials.filePath)
      await expect(fx.service.updateWecomCredential(oldId, { expectedRevision: fx.settings.revision(), secret: 'first-secret' }))
        .resolves.toEqual({ hasCredentials: true })
      expect(fx.credentials.read('wecom', oldId)).toBe('first-secret')
      expect(() => fx.credentials.bindWecomAccount(oldId, oldBot, true)).not.toThrow()
    } finally { await fx.manager.stop() }
  })

  it('已有收件且凭据丢失时，补写或清除 Secret 都不能替新 Bot 建立绑定', async () => {
    const fx = await fixture([oldId])
    try {
      fs.unlinkSync(fx.credentials.filePath)
      fx.settings.saveSettings({ channels: { wecom: fx.input.configuration } })
      const expectedRevision = fx.settings.revision()
      for (const secret of [null, 'new-secret']) {
        await expect(fx.service.updateWecomCredential(oldId, { expectedRevision, secret }))
          .rejects.toMatchObject({ code: 'CHANNEL_ACCOUNT_IDENTITY_MISMATCH' })
        expect(fs.existsSync(fx.credentials.filePath)).toBe(false)
      }
      expect(fx.old.stopCount).toBe(0)
      fx.credentials.set('wecom', oldId, 'unbound-secret')
      expect(() => fx.credentials.bindWecomAccount(oldId, newBot, true)).toThrow(expect.objectContaining({ code: 'CHANNEL_ACCOUNT_IDENTITY_MISMATCH' }))
    } finally { await fx.manager.stop() }
  })

  it('已有收件时可移除并重新设置同一 Bot 的 Secret，绑定始终保留', async () => {
    const fx = await fixture([oldId])
    try {
      const expectedRevision = fx.settings.revision()
      await expect(fx.service.updateWecomCredential(oldId, { expectedRevision, secret: null })).resolves.toEqual({ hasCredentials: false })
      expect(() => fx.credentials.bindWecomAccount(oldId, newBot, true)).toThrow(expect.objectContaining({ code: 'CHANNEL_ACCOUNT_IDENTITY_MISMATCH' }))
      await expect(fx.service.updateWecomCredential(oldId, { expectedRevision, secret: 'rotated' })).resolves.toEqual({ hasCredentials: true })
      expect(fx.credentials.read('wecom', oldId)).toBe('rotated')
    } finally { await fx.manager.stop() }
  })
})
