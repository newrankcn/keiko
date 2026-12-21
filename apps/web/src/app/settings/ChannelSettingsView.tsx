import { useEffect, useRef, useState } from 'react'
import type {
  AgentSummary, ChannelAccountSummary, ChannelBindingSetting, DmScope,
  WecomChannelAccountSetting, WecomChannelConfiguration, WecomGroupSetting,
} from '@keiko/protocol'
import { AlertCircle, Loader2, MessageSquare, Plus, RefreshCw, Save, Trash2 } from 'lucide-react'
import { toast } from 'sonner'
import {
  getWecomChannelConfiguration, listChannels,
  updateWecomChannelConfiguration, updateWecomChannelCredential,
} from '../../models/gateway/api.js'
import { getVersionConflictMessage, isVersionConflictError } from '../../models/gateway/version-conflict.js'
import { Badge } from '../../ui/badge.js'
import {
  CHANNEL_STATUS_LABELS,
  describeChannelStatusAlert,
  getChannelStatusBadgeVariant,
} from './channel-status-display.js'
import { DmScopeGuide } from './DmScopeGuide.js'
import { VersionConflictBanner } from '../../ui/version-conflict-banner.js'
import { Button } from '../../ui/button.js'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { EmptyState } from '../../ui/empty-state.js'
import { IconButton } from '../../ui/icon-button.js'
import { Input } from '../../ui/input.js'
import { Textarea } from '../../ui/textarea.js'

const selectClass = 'h-9 w-full rounded-md border border-input bg-card px-3 text-[13px] disabled:opacity-50'
const cardClass = 'space-y-4 rounded-lg border border-border bg-card p-5'
const scopes: { value: DmScope; label: string }[] = [
  { value: 'main', label: '不隔离（所有私聊共享上下文）' },
  { value: 'per-channel-peer', label: '按渠道和用户隔离' },
  { value: 'per-account-channel-peer', label: '按机器人和用户隔离' },
]

type GroupDraft = { id: string; allowFrom: string; reasoningDisplay: '' | 'off' | 'summary' }
type AccountDraft = Omit<WecomChannelAccountSetting, 'allowFrom' | 'groupAllowFrom' | 'groups'> & {
  allowFrom: string; groupAllowFrom: string; groups: GroupDraft[]
}
type BindingDraft = { agentId: string; kind: 'account' | 'user' | 'group'; ids: string; dmScope: DmScope }
type SecretDraft = string | null
type Confirmation = { kind: 'reload' } | { kind: 'account'; id: string }

/** 企业微信渠道配置页；草稿与运行状态分离，Secret 随配置统一提交但不回显、不写入浏览器存储。 */
export function ChannelSettingsView({ agents, defaultAgentId }: {
  agents: readonly AgentSummary[]; defaultAgentId: string
}) {
  const [snapshot, setSnapshot] = useState<WecomChannelConfiguration | null>(null)
  const [enabled, setEnabled] = useState(false)
  const [accounts, setAccounts] = useState<Record<string, AccountDraft>>({})
  const [bindings, setBindings] = useState<Record<string, BindingDraft[]>>({})
  const [selectedId, setSelectedId] = useState('')
  const [query, setQuery] = useState('')
  const [statuses, setStatuses] = useState<ChannelAccountSummary[]>([])
  const [statusError, setStatusError] = useState('')
  const [loading, setLoading] = useState(true)
  const [reload, setReload] = useState(0)
  const [error, setError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [dirty, setDirty] = useState(false)
  const [statusRefresh, setStatusRefresh] = useState(0)
  const [pending, setPending] = useState(false)
  const [secretDrafts, setSecretDrafts] = useState<Record<string, SecretDraft>>({})
  const [addOpen, setAddOpen] = useState(false)
  const [newId, setNewId] = useState('')
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  const mounted = useRef(false)
  const saving = useRef(false)
  const editedAccounts = useRef(new Set<string>())

  const applyConfiguration = (result: WecomChannelConfiguration, clearSecrets = true) => {
    editedAccounts.current.clear()
    setSnapshot(result)
    setEnabled(result.configuration.enabled === true)
    setAccounts(Object.fromEntries(Object.entries(result.configuration.accounts).map(([id, account]) => [id, accountDraft(account)])))
    setBindings(Object.fromEntries(Object.keys(result.configuration.accounts).map((id) => [id,
      result.bindings.filter((binding) => binding.match.accountId === id).map(bindingDraft),
    ])))
    setSelectedId((current) => Object.hasOwn(result.configuration.accounts, current) ? current : Object.keys(result.configuration.accounts)[0] ?? '')
    setDirty(false)
    setSaveError('')
    setSecretDrafts((current) => clearSecrets
      ? {}
      : Object.fromEntries(Object.entries(current).filter(([id]) => Object.hasOwn(result.configuration.accounts, id))))
  }

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    setError('')
    getWecomChannelConfiguration(controller.signal)
      .then((result) => { if (!controller.signal.aborted) applyConfiguration(result) })
      .catch((failure: Error) => { if (!controller.signal.aborted) setError(failure.message) })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [reload])

  useEffect(() => {
    const controller = new AbortController()
    const refresh = async () => {
      try {
        const result = await listChannels(controller.signal)
        if (!controller.signal.aborted) { setStatuses(result.filter((item) => item.channelType === 'wecom')); setStatusError('') }
      } catch (failure) {
        if (!controller.signal.aborted) setStatusError((failure as Error).message)
      }
    }
    void refresh()
    return () => { controller.abort() }
  }, [reload, statusRefresh])

  const editable = snapshot?.editable === true
  const disabled = loading || pending || !editable
  const account = accounts[selectedId]
  const status = statuses.find((item) => item.accountId === selectedId)
  const statusAlert = describeChannelStatusAlert(status)
  const filteredIds = Object.keys(accounts).filter((id) => `${id} ${accounts[id]?.botId ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()))
  const credentialStatus = snapshot?.credentials[selectedId]
  const hasSecretDraft = Object.hasOwn(secretDrafts, selectedId)
  const secretDraft = hasSecretDraft ? secretDrafts[selectedId] : undefined
  const hasSecretChanges = Object.keys(secretDrafts).some((id) => Object.hasOwn(accounts, id))
  const savedAccount = snapshot?.configuration.accounts[selectedId]
  const legacyDisabledDm = Boolean(savedAccount?.enabled && savedAccount.dmPolicy !== 'open' && savedAccount.dmPolicy !== 'allowlist')
  const hasLegacyDisabledDm = Boolean(snapshot && Object.entries(snapshot.configuration.accounts).some(([id, item]) => item.enabled && Object.hasOwn(accounts, id) && item.dmPolicy !== 'open' && item.dmPolicy !== 'allowlist'))
  const hasChanges = dirty || hasSecretChanges
  const updateAccount = (next: AccountDraft) => {
    editedAccounts.current.add(selectedId)
    setAccounts((current) => ({ ...current, [selectedId]: next }))
    setDirty(true)
  }
  const updateBindings = (next: BindingDraft[]) => {
    editedAccounts.current.add(selectedId)
    setBindings((current) => ({ ...current, [selectedId]: next }))
    setDirty(true)
  }
  const updateSecretDraft = (id: string, value: string) => {
    setSecretDrafts((current) => value ? { ...current, [id]: value } : omitKey(current, id))
  }
  const markSecretRemoval = (id: string) => {
    setSecretDrafts((current) => ({ ...current, [id]: null }))
  }
  const clearSecretDraft = (id: string) => {
    setSecretDrafts((current) => omitKey(current, id))
  }

  /** 更换机器人时把新 Secret 交给认证切换流程，其余凭据变更仍独立保存。 */
  const saveConfiguration = async () => {
    if (!snapshot || disabled || saving.current || (!hasChanges && !snapshot.applyErrorCode && !hasLegacyDisabledDm)) return
    saving.current = true
    setPending(true)
    setSaveError('')
    const needSaveConfig = dirty || Boolean(snapshot.applyErrorCode) || hasLegacyDisabledDm
    const secretEntries = Object.entries(secretDrafts).filter(([id]) => Object.hasOwn(accounts, id))
    let savedConfig = false
    let savedSecrets = 0
    let removedSecrets = 0
    let failedSecretAccount = ''
    try {
      let configuration: { enabled: boolean; accounts: Record<string, WecomChannelAccountSetting> } | undefined
      let routes: ChannelBindingSetting[] | undefined
      if (needSaveConfig) {
        // 停用账号可能仍被删除任务占用。保留未编辑的账号和路由，避免写入表单默认值。
        const preserved = new Set<string>()
        configuration = {
          enabled,
          accounts: Object.fromEntries(Object.entries(accounts).map(([id, value]) => {
            const saved = snapshot.configuration.accounts[id]
            if (saved && !saved.enabled && !editedAccounts.current.has(id)) {
              preserved.add(id)
              return [id, saved]
            }
            return [id, accountSetting(value)]
          })),
        }
        const missingDefault = Object.keys(accounts).find((id) => accounts[id]?.enabled && !(bindings[id] ?? []).some((route) => route.kind === 'account'))
        if (missingDefault) throw new Error(`账号「${missingDefault}」缺少“所有消息（默认兜底）”路由`)
        const changed = Object.entries(bindings).filter(([id]) => !preserved.has(id))
        const changedRoutes = changed.flatMap(([id, values]) => values.map((value): ChannelBindingSetting => ({
          agentId: value.agentId,
          match: { channel: 'wecom', accountId: id,
            ...(value.kind === 'user' ? { userIds: parseIds(value.ids) } : value.kind === 'group' ? { groupIds: parseIds(value.ids) } : {}),
          },
          ...(value.kind !== 'group' ? { session: { dmScope: value.dmScope } } : {}),
        })))
        routes = [...snapshot.bindings.filter((binding) => preserved.has(binding.match.accountId)), ...changedRoutes]
      }
      for (const [id, value] of secretEntries) {
        if (value !== null && (!value || value === '...' || value.trim() !== value)) {
          throw new Error(`账号「${id}」的 Secret 必须为非空且无首尾空白的字符串`)
        }
      }

      let revision = snapshot.settingsRevision
      let lastApplyErrorCode: WecomChannelConfiguration['applyErrorCode']
      let replacementId: string | undefined
      if (needSaveConfig && configuration && routes) {
        const replacements = Object.entries(configuration.accounts).filter(([id, value]) => {
          const prior = snapshot.configuration.accounts[id]?.botId
          return prior && prior !== value.botId
        })
        if (replacements.length > 1) throw new Error('请一次更换一个机器人。')
        const replacement = replacements[0]
        replacementId = replacement?.[0]
        const replacementSecret = replacementId ? secretDrafts[replacementId] : undefined
        if (replacementId && typeof replacementSecret !== 'string') throw new Error('请填写新机器人的 Secret，再保存并验证连接。')
        const result = await updateWecomChannelConfiguration({ expectedRevision: revision, configuration, bindings: routes,
          ...(replacementId && replacementSecret ? { replacement: { accountId: replacementId, secret: replacementSecret } } : {}) })
        if (!mounted.current) return
        savedConfig = true
        revision = result.settingsRevision
        lastApplyErrorCode = result.applyErrorCode
        applyConfiguration(result, false)
        if (replacement) {
          const nextId = Object.keys(result.configuration.accounts).find((id) => result.configuration.accounts[id]?.botId === replacement[1].botId)
          if (nextId) setSelectedId(nextId)
          savedSecrets += 1
        }
      }

      for (const [id, value] of secretEntries) {
        if (id === replacementId) continue
        failedSecretAccount = id
        const result = await updateWecomChannelCredential(id, { expectedRevision: revision, secret: value })
        if (!mounted.current) return
        failedSecretAccount = ''
        lastApplyErrorCode = result.applyErrorCode
        if (value === null) removedSecrets += 1
        else savedSecrets += 1
        setSecretDrafts((current) => omitKey(current, id))
        setSnapshot((current) => current ? {
          ...current,
          applyErrorCode: result.applyErrorCode,
          credentials: { ...current.credentials, [id]: result.hasCredentials ? 'configured' : 'missing' },
        } : current)
      }

      setStatusRefresh((value) => value + 1)
      if (lastApplyErrorCode) {
        const prefix = savedConfig && (savedSecrets + removedSecrets > 0)
          ? '配置和 Secret 已保存'
          : savedConfig ? '配置已保存' : 'Secret 变更已保存'
        setSaveError(`${prefix}，但在线应用失败。请再次保存配置重试，无需重新输入已保存的 Secret。`)
        toast.warning(`${prefix}，但在线应用失败`)
      } else if (savedConfig && (savedSecrets > 0 || removedSecrets > 0)) {
        toast.success('渠道配置和 Secret 已保存并应用')
      } else if (savedConfig) {
        toast.success('渠道配置已保存并应用')
      } else if (removedSecrets > 0 && savedSecrets === 0) {
        toast.success('Secret 已移除，账号连接已关闭')
      } else {
        toast.success('Secret 已保存并应用到渠道连接')
      }
    } catch (failure) {
      if (mounted.current) {
        if (savedConfig || savedSecrets > 0 || removedSecrets > 0) {
          setStatusRefresh((value) => value + 1)
        }
        if (isVersionConflictError(failure)) {
          setSaveError('__CONFLICT__')
          toast.error(getVersionConflictMessage('渠道配置'))
        } else if (failedSecretAccount && (savedConfig || savedSecrets > 0 || removedSecrets > 0)) {
          const message = `部分变更已保存，但账号「${failedSecretAccount}」的 Secret 保存失败：${(failure as Error).message}。未保存的 Secret 已保留，可再次点击“保存配置”重试。`
          setSaveError(message)
          toast.error(message)
        } else {
          setSaveError((failure as Error).message)
          toast.error(`${failedSecretAccount ? '凭据保存失败' : '保存失败'}：${(failure as Error).message}`)
        }
      }
    } finally { saving.current = false; if (mounted.current) setPending(false) }
  }

  const addAccount = () => {
    if (disabled || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(newId) || Object.hasOwn(accounts, newId)) return
    const id = newId
    editedAccounts.current.add(id)
    setAccounts((current) => ({ ...current, [id]: accountDraft({ enabled: true, dmPolicy: 'open' }) }))
    setBindings((current) => ({ ...current, [id]: [{ agentId: defaultAgentId, kind: 'account', ids: '', dmScope: 'main' }] }))
    setSelectedId(id)
    setQuery('')
    setDirty(true)
    setAddOpen(false)
    setNewId('')
  }

  const confirm = () => {
    if (confirmation?.kind === 'reload') setReload((value) => value + 1)
    if (confirmation?.kind === 'account') {
      const id = confirmation.id
      setAccounts((current) => omitKey(current, id))
      setBindings((current) => omitKey(current, id))
      setSecretDrafts((current) => omitKey(current, id))
      setSelectedId(Object.keys(accounts).find((key) => key !== id) ?? '')
      setDirty(true)
    }
    setConfirmation(null)
  }

  return <div className="flex h-full min-h-0 min-w-0 flex-1 overflow-hidden bg-background">
    <aside className="flex w-[280px] shrink-0 flex-col border-r border-border bg-card/60">
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-border px-4">
        <h2 className="text-sm font-semibold">渠道配置</h2>
        <IconButton aria-label="新增企业微信账号" tooltip="新增企业微信账号" size="icon-sm" disabled={disabled} onClick={() => setAddOpen(true)}><Plus className="h-4 w-4" /></IconButton>
      </div>
      <div className="space-y-3 p-3">
        <div className="flex items-center gap-2 rounded-lg bg-primary/10 px-3 py-3 text-primary"><MessageSquare className="h-4 w-4" /><span className="text-[13px] font-medium">企业微信</span><Badge variant="outline" className="ml-auto">{Object.keys(accounts).length}</Badge></div>
        <Input type="search" aria-label="搜索企业微信账号" placeholder="搜索账号 ID 或 Bot ID" value={query} onChange={(event) => setQuery(event.target.value)} className="h-8 text-xs" />
      </div>
      <nav aria-label="企业微信账号列表" className="min-h-0 flex-1 space-y-1 overflow-y-auto px-2 pb-3">
        {loading && !snapshot ? <p role="status" className="p-5 text-center text-xs text-muted-foreground">正在加载渠道…</p> : filteredIds.map((id) => {
          const running = statuses.find((item) => item.accountId === id)
          return <button key={id} type="button" disabled={pending} aria-current={id === selectedId ? 'page' : undefined}
            onClick={() => setSelectedId(id)}
            className={`w-full rounded-lg px-3 py-3 text-left disabled:opacity-50 ${id === selectedId ? 'bg-primary/10 text-primary' : 'hover:bg-secondary'}`}>
            <span className="block truncate text-[13px] font-medium">{id}</span>
            <span className={`mt-1 block text-[11px] ${running?.status === 'degraded' || running?.status === 'misconfigured' ? 'text-destructive' : 'text-muted-foreground'}`}>
              {running ? CHANNEL_STATUS_LABELS[running.status] : '尚未加载到运行状态'}
            </span>
          </button>
        })}
        {!loading && !filteredIds.length && <p className="px-3 py-6 text-center text-xs text-muted-foreground">{query ? '没有匹配的账号' : '尚未配置企业微信账号'}</p>}
      </nav>
      <p className="border-t border-border p-4 text-xs leading-5 text-muted-foreground">当前支持企业微信智能机器人，以长连接接收消息。配置保存后自动应用，无需重启 Gateway。</p>
    </aside>

    <section className="flex min-w-0 flex-1 flex-col overflow-hidden">
      <header className="flex min-h-[72px] shrink-0 flex-wrap items-center gap-3 border-b border-border px-6 py-4">
        <div className="min-w-0 flex-1"><h2 className="text-base font-semibold">企业微信</h2><p className="mt-1 text-xs text-muted-foreground">管理机器人接入、访问范围和智能体路由</p></div>
        <IconButton aria-label="重新加载渠道配置" tooltip="重新加载渠道配置" size="icon-sm" disabled={loading || pending} onClick={() => hasChanges ? setConfirmation({ kind: 'reload' }) : setReload((value) => value + 1)}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /></IconButton>
        <Button size="sm" disabled={disabled || (!hasChanges && !snapshot?.applyErrorCode && !hasLegacyDisabledDm)} onClick={() => { void saveConfiguration() }} className="gap-1.5">{pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}保存配置</Button>
      </header>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-6">
        <div className="max-w-4xl space-y-5">
          {error && <p role="alert" className="text-xs text-destructive">加载配置失败：{error}</p>}
          {saveError === '__CONFLICT__'
            ? <VersionConflictBanner message={getVersionConflictMessage('渠道配置')} disabled={disabled} onRefresh={() => { setSaveError(''); setReload((value) => value + 1) }} />
            : saveError && <p role="alert" className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-xs text-destructive">{saveError}</p>}
          {snapshot && <>
            <div role="status" className="rounded-lg border border-border bg-secondary/40 p-3 text-xs leading-5 text-muted-foreground">
              {hasChanges ? '有未保存的配置或 Secret 修改。保存后自动应用到连接和消息路由。' : snapshot.applyErrorCode ? '修改已保存，但在线应用失败。请再次保存配置重试。' : '保存后自动应用，并按需重新建立账号连接，无需重启 Gateway。连接状态见下方。'}
            </div>
            {!editable && <p role="status" className="text-xs text-muted-foreground">渠道由宿主显式配置，此处仅供查看，请在宿主中修改。</p>}
            <label className="flex items-center justify-between gap-4 rounded-lg border border-border bg-card p-5">
              <span><span className="block text-sm font-semibold">启用企业微信渠道</span><span className="mt-1 block text-xs text-muted-foreground">渠道和账号均启用时，机器人才能连接。</span></span>
              <input type="checkbox" aria-label="启用企业微信渠道" checked={enabled} disabled={disabled} onChange={(event) => { setEnabled(event.target.checked); setDirty(true) }} className="h-4 w-4 accent-primary" />
            </label>
          </>}
          {account && snapshot ? <>
            <div className="flex items-center justify-between gap-3"><h3 className="truncate text-sm font-semibold">账号 · {selectedId}</h3><Button variant="ghost" size="sm" disabled={disabled} onClick={() => setConfirmation({ kind: 'account', id: selectedId })} className="gap-1.5 text-destructive"><Trash2 className="h-3.5 w-3.5" />移除账号</Button></div>
            <section className={cardClass} aria-label="当前运行状态">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">当前运行状态</h3>
                <div className="flex items-center gap-2">
                  <Badge variant={getChannelStatusBadgeVariant(status?.status)}>{status ? CHANNEL_STATUS_LABELS[status.status] : '尚未加载'}</Badge>
                  <IconButton aria-label="刷新运行状态" tooltip="刷新运行状态" size="icon-sm" disabled={pending} onClick={() => setStatusRefresh((value) => value + 1)}><RefreshCw className="h-3.5 w-3.5" /></IconButton>
                </div>
              </div>
              {statusError && <p role="alert" className="text-xs text-destructive">运行状态更新失败：{statusError}</p>}
              {statusAlert && <div
                role="alert"
                className={`flex items-start gap-2 rounded-md border p-3 text-xs leading-5 ${
                  statusAlert.tone === 'error'
                    ? 'border-destructive/25 bg-destructive/5 text-destructive'
                    : 'border-warning/30 bg-warning/10 text-warning'
                }`}
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <div className="min-w-0 space-y-1">
                  <p className="font-medium">{statusAlert.title}</p>
                  {statusAlert.detail && <p className="break-words text-foreground/85">详情：{statusAlert.detail}</p>}
                  {(statusAlert.code || statusAlert.occurredAt) && <p className="text-[11px] text-muted-foreground">
                    {statusAlert.code ? `错误码：${statusAlert.code}` : ''}
                    {statusAlert.code && statusAlert.occurredAt ? ' · ' : ''}
                    {statusAlert.occurredAt ? `发生时间：${new Date(statusAlert.occurredAt).toLocaleString()}` : ''}
                  </p>}
                </div>
              </div>}
              {status ? <>
                <p className="text-xs text-muted-foreground">默认智能体：{status.defaultAgentId ?? '未绑定'} · 排队 {status.queuedCount} · 执行中 {status.activeRunCount} · 等待审批 {status.waitingApprovalRunCount}</p>
                <p className="text-xs text-muted-foreground">最近连接：{status.lastConnectedAt ? new Date(status.lastConnectedAt).toLocaleString() : '尚未连接'}</p>
              </> : <p className="text-xs text-muted-foreground">新账号保存配置和 Secret 后，可在此查看连接状态。</p>}
            </section>
            <fieldset disabled={disabled} className="space-y-5">
              <section className={cardClass} aria-label="机器人接入">
                <h3 className="text-sm font-semibold">机器人接入</h3>
                <label className="flex items-center gap-2 text-[13px]"><input type="checkbox" checked={account.enabled === true} onChange={(event) => updateAccount({ ...account, enabled: event.target.checked })} className="accent-primary" />启用此账号</label>
                <label className="block space-y-2 text-xs">Bot ID<Input value={account.botId ?? ''} placeholder="在企业微信智能机器人中获取" onChange={(event) => updateAccount({ ...account, botId: event.target.value })} /><span className="block text-muted-foreground">更换 Bot ID 时请同时填写新 Secret。新机器人验证通过后才切换，旧账号的待处理消息会关闭。</span></label>
                <section className="space-y-2" aria-label="机器人 Secret">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="wecom-account-secret" className="text-xs font-medium">Secret</label>
                    <div className="flex items-center gap-2">
                      <Badge variant={credentialStatus === 'configured' ? 'success' : credentialStatus === 'unavailable' ? 'destructive' : 'secondary'}>{credentialStatus === 'configured' ? '已配置' : credentialStatus === 'unavailable' ? '读取异常' : '未配置'}</Badge>
                      {secretDraft === null
                        ? <>
                          <Badge variant="outline">待移除</Badge>
                          <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs" onClick={() => clearSecretDraft(selectedId)}>撤销移除</Button>
                        </>
                        : <>
                          {typeof secretDraft === 'string' && <Badge variant="outline">待保存</Badge>}
                          {credentialStatus === 'configured' && <Button type="button" variant="ghost" size="sm" className="h-6 px-2 text-xs text-destructive" onClick={() => markSecretRemoval(selectedId)}>移除 Secret</Button>}
                        </>}
                    </div>
                  </div>
                  <Input
                    id="wecom-account-secret"
                    type="password"
                    aria-label="机器人 Secret"
                    autoComplete="new-password"
                    value={typeof secretDraft === 'string' ? secretDraft : ''}
                    placeholder={secretDraft === null ? '保存后将移除当前 Secret；输入新值可改为替换' : credentialStatus === 'configured' ? '已配置，留空保持不变；输入新值可替换' : '输入企业微信提供的 Secret'}
                    onChange={(event) => updateSecretDraft(selectedId, event.target.value)}
                  />
                  <p className="text-xs leading-5 text-muted-foreground">
                    {secretDraft === null
                      ? '保存配置后将移除已配置的 Secret 并关闭该账号连接；点击“撤销移除”或输入新值可取消。'
                      : credentialStatus === 'unavailable'
                        ? 'Secret 独立保存，仅用于机器人认证。凭据文件暂不可读，请检查 Gateway 上的文件格式和权限后重试。'
                        : '与 Bot ID 等设置随“保存配置”一并提交，独立保存到凭据文件且不回显；留空保留已有 Secret。'}
                  </p>
                </section>
                <label className="block space-y-2 text-xs">欢迎语<Textarea value={account.welcomeMessage ?? ''} placeholder="留空使用默认欢迎语" onChange={(event) => updateAccount({ ...account, welcomeMessage: event.target.value })} /><span className="block text-muted-foreground">最多 1000 个 UTF-8 字节。</span></label>
                <label className="block space-y-2 text-xs">思考内容展示<select className={selectClass} value={account.reasoningDisplay ?? 'summary'} onChange={(event) => updateAccount({ ...account, reasoningDisplay: event.target.value as 'summary' | 'off' })}><option value="summary">显示思考摘要</option><option value="off">关闭</option></select></label>
              </section>
              <section className={cardClass} aria-label="访问范围">
                <h3 className="text-sm font-semibold">访问范围</h3>
                <label className="block space-y-2 text-xs">私聊访问<select className={selectClass} value={account.dmPolicy === 'allowlist' ? 'allowlist' : 'open'} onChange={(event) => updateAccount({ ...account, dmPolicy: event.target.value as AccountDraft['dmPolicy'] })}><option value="open">允许所有用户</option><option value="allowlist">仅允许名单中的用户</option></select></label>
                {legacyDisabledDm && <p className="text-xs leading-5 text-muted-foreground">当前已保存配置仍处于关闭私聊状态，点击“保存配置”后将按上方选项生效。</p>}
                {account.dmPolicy === 'allowlist' && <label className="block space-y-2 text-xs">允许的用户 ID<Textarea value={account.allowFrom} placeholder="每行一个用户 ID，也可用逗号分隔" onChange={(event) => updateAccount({ ...account, allowFrom: event.target.value })} /></label>}
                <label className="block space-y-2 text-xs">群聊访问<select className={selectClass} value={account.groupPolicy ?? 'disabled'} onChange={(event) => updateAccount({ ...account, groupPolicy: event.target.value as AccountDraft['groupPolicy'] })}><option value="disabled">关闭群聊</option><option value="allowlist">仅允许名单中的群</option><option value="open">允许所有群</option></select></label>
                {account.groupPolicy === 'allowlist' && <label className="block space-y-2 text-xs">允许的群 ID<Textarea value={account.groupAllowFrom} placeholder="每行一个群 ID，也可用逗号分隔" onChange={(event) => updateAccount({ ...account, groupAllowFrom: event.target.value })} /></label>}
                <p className="text-xs leading-5 text-muted-foreground">用户和群 ID 精确匹配。路由到智能体不会自动授予访问权限。</p>
                {account.groupPolicy !== 'disabled' && <>
                  <div className="flex items-center justify-between"><h4 className="text-xs font-medium">群单独设置</h4><Button type="button" variant="outline" size="sm" onClick={() => updateAccount({ ...account, groups: [...account.groups, { id: '', allowFrom: '', reasoningDisplay: '' }] })}>添加群设置</Button></div>
                  {account.groups.map((group, index) => <div key={index} className="space-y-3 rounded-md border border-border p-3">
                    <div className="flex items-center gap-2"><Input aria-label="群 ID" placeholder="群 ID" value={group.id} onChange={(event) => updateAccount({ ...account, groups: account.groups.map((item, i) => i === index ? { ...item, id: event.target.value } : item) })} /><IconButton aria-label="移除群设置" tooltip="移除群设置" size="icon-sm" onClick={() => updateAccount({ ...account, groups: account.groups.filter((_, i) => i !== index) })}><Trash2 className="h-3.5 w-3.5" /></IconButton></div>
                    <label className="block space-y-2 text-xs">允许的群成员<Textarea value={group.allowFrom} placeholder="留空允许所有群成员，否则每行一个用户 ID" onChange={(event) => updateAccount({ ...account, groups: account.groups.map((item, i) => i === index ? { ...item, allowFrom: event.target.value } : item) })} /></label>
                    <label className="block space-y-2 text-xs">思考内容展示<select className={selectClass} value={group.reasoningDisplay} onChange={(event) => updateAccount({ ...account, groups: account.groups.map((item, i) => i === index ? { ...item, reasoningDisplay: event.target.value as GroupDraft['reasoningDisplay'] } : item) })}><option value="">跟随账号设置</option><option value="summary">显示思考摘要</option><option value="off">关闭</option></select></label>
                  </div>)}
                </>}
              </section>
              <ChannelRoutes agents={agents} routes={bindings[selectedId] ?? []} onChange={updateBindings} />
            </fieldset>
          </> : !loading && snapshot ? <EmptyState icon={MessageSquare} title="添加企业微信机器人" description="使用机器人 Bot ID 和 Secret 接入，选择智能体并配置允许访问的用户或群。" action={<Button disabled={disabled} onClick={() => setAddOpen(true)}><Plus className="mr-1 h-4 w-4" />新增账号</Button>} /> : loading ? <div role="status" className="flex items-center gap-2 py-8 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />正在加载渠道配置…</div> : null}
        </div>
      </div>
    </section>

    <Dialog open={addOpen} onOpenChange={setAddOpen}><DialogContent><DialogHeader><DialogTitle>新增企业微信账号</DialogTitle><DialogDescription>账号 ID 用于保存接入配置，创建后保持不变。可以接入多个机器人。</DialogDescription></DialogHeader>
      <label className="space-y-2 text-xs">账号 ID<Input autoFocus value={newId} maxLength={64} placeholder="例如 corp-bot-1" onChange={(event) => setNewId(event.target.value)} /></label>
      <p className="text-xs text-muted-foreground">使用 1–64 个小写字母、数字、下划线或连字符，以字母或数字开头。</p>
      {Object.hasOwn(accounts, newId) && <p role="alert" className="text-xs text-destructive">此账号 ID 已存在。</p>}
      <DialogFooter><Button variant="outline" onClick={() => setAddOpen(false)}>取消</Button><Button disabled={disabled || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(newId) || Object.hasOwn(accounts, newId)} onClick={addAccount}>添加账号</Button></DialogFooter>
    </DialogContent></Dialog>
    <Dialog open={!!confirmation} onOpenChange={(open) => { if (!open && !pending) setConfirmation(null) }}><DialogContent><DialogHeader>
      <DialogTitle>{confirmation?.kind === 'reload' ? '重新加载配置' : '移除账号配置'}</DialogTitle>
      <DialogDescription>{confirmation?.kind === 'reload' ? '重新加载会丢弃当前未保存的配置和 Secret 草稿。' : confirmation?.kind === 'account' ? `账号「${confirmation.id}」及其路由将在保存后立即移除。历史身份和已有任务继续保留，未开始消息和待投递回复将按账号移除规则收口。独立保存的 Secret 会保留。` : ''}</DialogDescription>
    </DialogHeader><DialogFooter><Button variant="outline" disabled={pending} onClick={() => setConfirmation(null)}>取消</Button><Button variant={confirmation?.kind === 'reload' ? 'default' : 'destructive'} disabled={pending} onClick={confirm}>确认</Button></DialogFooter></DialogContent></Dialog>
  </div>
}

/** 账号默认路由与精确用户、群路由共用当前已装配的智能体列表。 */
function ChannelRoutes({ agents, routes, onChange }: {
  agents: readonly AgentSummary[]; routes: BindingDraft[]; onChange: (value: BindingDraft[]) => void
}) {
  const update = (index: number, value: Partial<BindingDraft>) => onChange(routes.map((item, i) => i === index ? { ...item, ...value } : item))
  const activeScopes = [...new Set(routes.filter((item) => item.kind !== 'group').map((item) => item.dmScope))]
  return <section className={cardClass} aria-label="智能体路由">
    <div className="flex items-center justify-between gap-3">
      <div className="flex items-center gap-1.5">
        <h3 className="text-sm font-semibold">智能体路由</h3>
        <DmScopeGuide activeScopes={activeScopes} />
      </div>
      <Button type="button" variant="outline" size="sm" onClick={() => onChange([...routes, { agentId: agents[0]?.id ?? '', kind: routes.some((item) => item.kind === 'account') ? 'user' : 'account', ids: '', dmScope: 'main' }])}>添加路由</Button>
    </div>
    <p className="text-xs leading-5 text-muted-foreground">已启用账号须有一条“所有消息（默认兜底）”路由；指定用户的私聊或指定群聊会优先匹配。</p>
    {routes.map((route, index) => <div key={index} className="space-y-3 rounded-md border border-border p-3">
      <div className="flex items-end gap-2">
        <label className="min-w-0 flex-1 space-y-2 text-xs">匹配范围<select className={selectClass} value={route.kind} onChange={(event) => update(index, { kind: event.target.value as BindingDraft['kind'] })}><option value="account">所有消息（默认兜底）</option><option value="user">指定用户的私聊（优先匹配）</option><option value="group">指定群聊（优先匹配）</option></select></label>
        <IconButton aria-label="移除路由" tooltip="移除路由" size="icon-sm" onClick={() => onChange(routes.filter((_, i) => i !== index))}><Trash2 className="h-3.5 w-3.5" /></IconButton>
      </div>
      {route.kind !== 'account' && <label className="block space-y-2 text-xs">{route.kind === 'user' ? '用户 ID' : '群 ID'}<Textarea value={route.ids} placeholder="每行一个 ID，也可用逗号分隔" onChange={(event) => update(index, { ids: event.target.value })} /></label>}
      <label className="block space-y-2 text-xs">目标智能体<select className={selectClass} value={route.agentId} onChange={(event) => update(index, { agentId: event.target.value })}>
        {!agents.some((agent) => agent.id === route.agentId) && <option value={route.agentId}>{route.agentId || '请选择智能体'}（不可用）</option>}
        {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name ?? agent.id} · {agent.id}</option>)}
      </select></label>
      {route.kind !== 'group' && <label className="block space-y-2 text-xs">私聊会话范围<select className={selectClass} value={route.dmScope} onChange={(event) => update(index, { dmScope: event.target.value as BindingDraft['dmScope'] })}>{scopes.map((scope) => <option key={scope.value} value={scope.value}>{scope.label}</option>)}</select></label>}
    </div>)}
  </section>
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([id]) => id !== key))
}

function parseIds(value: string): string[] {
  return value.split(/[\n,，]/).map((id) => id.trim()).filter(Boolean)
}

function accountDraft(account: WecomChannelAccountSetting): AccountDraft {
  return { ...account, dmPolicy: account.dmPolicy === 'allowlist' ? 'allowlist' : 'open', groupPolicy: account.groupPolicy ?? 'disabled',
    allowFrom: account.allowFrom?.join('\n') ?? '', groupAllowFrom: account.groupAllowFrom?.join('\n') ?? '',
    groups: Object.entries(account.groups ?? {}).map(([id, value]) => ({ id, allowFrom: value.allowFrom?.join('\n') ?? '', reasoningDisplay: value.reasoningDisplay ?? '' })),
  }
}

/** 表单空值沿用服务端默认；群和名单的重复 ID 留给校验器明确拒绝。 */
function accountSetting(account: AccountDraft): WecomChannelAccountSetting {
  const { allowFrom, groupAllowFrom, groups, ...value } = account
  const groupMap: Record<string, WecomGroupSetting> = Object.create(null)
  if (value.groupPolicy !== 'disabled') for (const group of groups) {
    const id = group.id.trim()
    if (Object.hasOwn(groupMap, id)) throw new Error(`群设置重复：${id}`)
    groupMap[id] = { ...(group.allowFrom.trim() ? { allowFrom: parseIds(group.allowFrom) } : {}), ...(group.reasoningDisplay ? { reasoningDisplay: group.reasoningDisplay } : {}) }
  }
  return { ...value, botId: value.botId?.trim() || undefined, endpoint: value.endpoint?.trim() || undefined,
    welcomeMessage: value.welcomeMessage?.trim() || undefined,
    ...(value.dmPolicy === 'allowlist' ? { allowFrom: parseIds(allowFrom) } : {}),
    ...(value.groupPolicy === 'allowlist' ? { groupAllowFrom: parseIds(groupAllowFrom) } : {}),
    ...(Object.keys(groupMap).length ? { groups: groupMap } : {}),
  }
}

function bindingDraft(binding: ChannelBindingSetting): BindingDraft {
  return { agentId: binding.agentId.toLowerCase(), kind: binding.match.userIds ? 'user' : binding.match.groupIds ? 'group' : 'account',
    ids: (binding.match.userIds ?? binding.match.groupIds)?.join('\n') ?? '', dmScope: binding.session?.dmScope ?? 'main',
  }
}
