import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { GatewayConnectionError } from '@keiko/gateway-client'
import { EXTENSION_TRUST_NOTICE, isHostExtensionEnabled, isClientExtensionEnabled, resolveExtensionEntry, type ExtensionInstallPreview, type JsonValue, type ExtensionListResponse, type ExtensionSetting, type ExtensionView, type ExtensionHostStatus, type ExtensionHostPhase, type ExtensionToolDeclaration, type HostToolDescriptor } from '@keiko/protocol/extension/host'
import { gatewayClient } from '../../models/gateway/api.js'
import { ContributionView, useClientHost } from '../../runtime/slot-renderer.js'
import { ExtensionConfigForm } from './ExtensionConfigForm.js'
import { Button } from '../../ui/button.js'

const phaseLabels: Record<ExtensionHostPhase, string> = { preflight: '检查中', draining: '等待调用退出', stopping: '停止旧宿主', starting: '启动宿主', activating: '激活扩展', committed: '已生效', blocked: '已阻塞', failed: '操作失败' }
const sourceLabels: Record<NonNullable<ExtensionHostStatus['operation']>['source'], string> = { web: '页面操作', cli: '命令行', api: '管理接口', automatic: '自动恢复', uninstall: '卸载扩展' }

/** 失败提示直接提供可用于查日志的标识，避免只能反馈通用 500。 */
function operationErrorMessage(cause: unknown): string {
  if (!(cause instanceof GatewayConnectionError)) return cause instanceof Error ? cause.message : '扩展操作失败'
  return [cause.message, `错误码：${cause.code}${cause.status ? `（HTTP ${cause.status}）` : ''}`,
    ...(cause.requestId ? [`请求 ID：${cause.requestId}`] : []), ...(cause.operationId ? [`操作 ID：${cause.operationId}`] : [])].join('\n')
}

/** 安装、保存目标与重启生效分开；重启扩展会按最新配置重建共享宿主并同步 Client，不自动重发业务调用。 */
export function ExtensionSettingsView() {
  const navigate = useNavigate()
  const clientHost = useClientHost()
  useEffect(() => { clientHost?.visitView('onView:settings.section') }, [clientHost])
  const diagnostics = clientHost?.slots.diagnostics()
  const [catalog, setCatalog] = useState<ExtensionListResponse>(), [host, setHost] = useState<ExtensionHostStatus>()
  const [error, setError] = useState(''), [busy, setBusy] = useState(false)
  const [source, setSource] = useState('')
  const [preview, setPreview] = useState<{ value: ExtensionInstallPreview; revision: string }>()
  const refresh = async () => {
    const [extensions, status] = await Promise.all([gatewayClient.listExtensions(), gatewayClient.extensionHost()])
    setCatalog(extensions); setHost(status)
  }
  useEffect(() => {
    let disposed = false
    const load = async () => {
      try {
        const [extensions, status] = await Promise.all([gatewayClient.listExtensions(AbortSignal.timeout(5000)), gatewayClient.extensionHost(AbortSignal.timeout(5000))])
        if (!disposed) { setCatalog(extensions); setHost(status) }
      } catch (cause) { if (!disposed) setError(operationErrorMessage(cause)) }
    }
    void load()
    return () => { disposed = true }
  }, [])
  const act = async (work: () => Promise<unknown>) => {
    if (busy) return false
    setBusy(true); setError('')
    try { await work(); await refresh(); return true }
    catch (cause) { setError(operationErrorMessage(cause)); await refresh().catch(() => undefined); return false }
    finally { setBusy(false) }
  }
  const syncAfter = async (work: () => Promise<unknown>) => {
    try { await work() } finally { await clientHost?.refreshLatest().catch(() => undefined) }
  }
  const restartExtensions = () => act(() => syncAfter(async () => {
    if (!host) return
    const accepted = await gatewayClient.restartExtensionHost({
      expectedRevision: host.settingsRevision, expectedTargetFingerprint: host.targetFingerprint,
    })
    let operation = accepted.operation
    const deadline = Date.now() + 30000
    while (!['committed', 'blocked', 'failed'].includes(operation.phase)) {
      if (Date.now() >= deadline) throw new Error('扩展宿主操作仍在执行，请查看状态；不会自动重试')
      await new Promise((resolve) => setTimeout(resolve, 250))
      operation = await gatewayClient.extensionHostOperation(operation.operationId)
    }
    if (operation.phase !== 'committed') throw new Error(`${operation.reason ?? 'EXTENSION_ACTIVATION_FAILED'}\n操作 ID：${operation.operationId}`)
  }))
  const save = (extension: ExtensionView, settings: ExtensionSetting, inputs?: Record<string, JsonValue>) => act(() => syncAfter(() => gatewayClient.patchExtension(extension.extensionId, {
    expectedRevision: catalog!.settingsRevision, settings, ...(inputs && Object.keys(inputs).length ? { inputs } : {}),
  })))
  const viewKey = (id: string, contributionId: string) => JSON.stringify([id, contributionId])
  const recovering = host && ['failed', 'blocked', 'recovering'].includes(host.state)
  const operating = Boolean(host?.operation && !['committed', 'blocked', 'failed'].includes(host.operation.phase))
  const locked = busy || operating
  const stale = preview !== undefined && preview.revision !== catalog?.settingsRevision
  return <div className="flex min-w-0 flex-1 flex-col overflow-auto p-5 text-sm">
    <div className="flex items-center justify-between gap-2">
      <h2 className="text-lg font-semibold">扩展中心</h2>
      <Button variant="outline" size="sm" disabled={locked} onClick={() => void act(async () => undefined)}>刷新</Button>
    </div>
    <p className="my-3 rounded border p-3 text-xs leading-6">{EXTENSION_TRUST_NOTICE}</p>
    <p className="mb-3 text-xs text-muted-foreground">安装后可分别启用 Host 和 Client。Client 保存后同步，Host 变更在重启扩展后生效。重启扩展会按当前配置重新激活全部 Host 扩展并同步 Client。</p>
    {error && <p role="alert" className="mb-3 whitespace-pre-wrap break-words text-destructive">{error}</p>}
    {diagnostics?.get('catalog') && <p role="status" className="mb-3 text-xs">{diagnostics.get('catalog')}</p>}
    {host && <section className="mb-4 space-y-2 rounded border p-3">
      <p>扩展宿主：{host.state} · 近 5 分钟故障 {host.recoveryCount} 次</p>
      {host.operation && <div className="space-y-1">
        <p role="status">{operating ? '当前操作' : '上次操作结果'}：{phaseLabels[host.operation.phase]} {host.operation.reason ?? ''}</p>
        {host.operation.failedPhase && <p className="text-xs">失败阶段：{phaseLabels[host.operation.failedPhase]}</p>}
        <p className="text-xs text-muted-foreground">{sourceLabels[host.operation.source]} · <time dateTime={host.operation.finishedAt ?? host.operation.startedAt}>{new Date(host.operation.finishedAt ?? host.operation.startedAt).toLocaleString()}</time></p>
        <p className="break-all text-xs text-muted-foreground">操作 ID：{host.operation.operationId}</p>
      </div>}
      {host.blockers.length > 0 && <div className="space-y-2">
        <p className="text-xs text-muted-foreground">以下为上次阻塞检查记录；占用结束后可再次重启扩展，记录不会自动清除。</p>
        {host.blockers.map((blocker, index) => <div className="space-y-1 text-xs text-destructive" key={index}>
          <p>{blocker.extensionId ?? '宿主'} · {blocker.message ?? blocker.reason}</p>
          <p className="flex flex-wrap gap-x-2 break-all">
            <span>{blocker.reason}</span>
            {blocker.agentId && <span>Agent：{blocker.agentId}</span>}
            {blocker.runId && <button className="underline" disabled={busy} onClick={() => void act(async () => {
              const { run } = await gatewayClient.getRun(blocker.runId!)
              navigate(`/sessions/${encodeURIComponent(run.sessionId)}`)
            })}>查看任务 {blocker.runId}</button>}
            {blocker.callId && <span>调用 ID：{blocker.callId}</span>}
            {blocker.references !== undefined && <span>引用数：{blocker.references}</span>}
          </p>
        </div>)}
      </div>}
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={locked || host.state === 'starting' || host.state === 'stopping'} onClick={() => void restartExtensions()}>重启扩展</Button>
        {host.pendingChanges && <p className="text-xs text-muted-foreground">有待生效的后台变更，请重启扩展。</p>}
      </div>
      {recovering && <p className="text-xs text-muted-foreground">点击“重启扩展”将按当前已保存配置重新启动后台扩展，原任务与调用不会自动继续。</p>}
      {host.operation?.results.map((result) => <p key={result.extensionId} className="text-xs">{result.extensionId}：{result.status} {result.reason ?? ''}</p>)}
    </section>}
    <div className="flex flex-wrap gap-2">
      <input aria-label="扩展包名、本地路径或下载 URL" className="min-w-64 flex-1 rounded border p-2" disabled={locked} value={source} onChange={(event) => { setSource(event.target.value); setPreview(undefined) }} placeholder="npm 包名、Gateway 主机目录或 .tgz 路径、下载 URL" />
      <Button disabled={locked || !catalog || !source.trim()} onClick={() => void act(async () => {
        setPreview(undefined)
        const input = source.trim()
        const local = input.endsWith('.tgz') || /^(?:[/\\]|[A-Za-z]:[/\\]|\.\.?[/\\])/.test(input)
        const value = await gatewayClient.installExtension({ source: /^https?:\/\//i.test(input) ? { kind: 'url', url: input } :
          local ? { kind: 'local', path: input } : { kind: 'registry', spec: input }, dryRun: true, expectedRevision: catalog!.settingsRevision })
        setPreview({ value, revision: catalog!.settingsRevision })
      })}>预检安装／更新</Button>
    </div>
    <p className="mt-2 text-xs text-muted-foreground">目录使用 Gateway 主机上的明确路径。安装器按 npm 规则归档目录，并跳过作者脚本。</p>
    {preview && <div className="my-3 space-y-2 rounded border p-3">
      <p>{preview.value.candidate.package.description} · {preview.value.candidate.packageName} · {preview.value.candidate.package.version}</p>
      <p className="break-all text-xs">摘要 {preview.value.candidate.digest}</p>
      <p className="text-xs">Keiko 版本要求：{preview.value.candidate.package.engines.keiko} · API：{preview.value.candidate.package.keiko.api}</p>
      <p className="text-xs">权限：{preview.value.installation.approvedPermissions.join('、') || '无'} · 固定依赖 {preview.value.installation.dependencies.length} 项 · 安装脚本禁用</p>
      <ToolCatalog declared={preview.value.candidate.package.keiko.contributes?.tools} />
      <p className="text-xs">安装保留当前配置和默认数据，完成后选择版本、保存并重启扩展生效。</p>
      {stale && <p role="alert" className="text-destructive">配置已变化，请重新预检。</p>}
      <Button disabled={locked || stale} onClick={() => void act(async () => {
        await gatewayClient.installExtension({ source: preview.value.installation.source, expectedRevision: preview.revision, expectedDigest: preview.value.candidate.digest })
        setPreview(undefined)
      })}>确认仅安装</Button>
      <Button variant="ghost" onClick={() => setPreview(undefined)}>取消</Button>
    </div>}
    {catalog?.extensions.map((extension) => <ExtensionRow key={extension.extensionId} extension={extension} busy={locked} save={save}
      diagnostic={diagnostics?.get(extension.extensionId)} remove={() => act(() => syncAfter(() => gatewayClient.removeExtension(extension.extensionId, { expectedRevision: catalog.settingsRevision })))} />)}
    {clientHost?.slots.views('settings.section').map(({ extensionId, contribution }) => <section key={viewKey(extensionId, contribution.id)} className="my-3 space-y-2 rounded border p-3">
      <h3>{contribution.title ?? contribution.id}</h3>
      <ContributionView slot="settings.section" extensionId={extensionId} contributionId={contribution.id} props={{
        extensionId, theme: document.documentElement.classList.contains('dark') ? 'dark' : 'light', locale: document.documentElement.lang || 'zh-CN',
      }} />
    </section>)}
  </div>
}

/** 所选安装包和已应用 Host 可能不同；分开列出，避免把待重启的声明当成当前能力。 */
function ToolCatalog({ declared, applied }: {
  declared?: readonly ExtensionToolDeclaration[]
  applied?: readonly HostToolDescriptor[]
}) {
  if (!declared?.length && !applied?.length) return null
  const effects = { read: '读取', write: '写入', execute: '执行' }
  const list = (label: string, tools: readonly (ExtensionToolDeclaration | HostToolDescriptor)[]) => <div>
    <p className="font-medium">{label}（{tools.length}）</p>
    <ul className="max-h-48 space-y-1 overflow-auto" aria-label={label}>
      {tools.map((tool) => {
        const name = 'name' in tool ? tool.name : tool.id
        return <li key={name} className="break-words"><code className="break-all">{name}</code> · 声明：{effects[tool.effect]}（{tool.effect}） · {tool.description}</li>
      })}
    </ul>
  </div>
  return <div className="space-y-2 rounded bg-muted/50 p-2 text-xs">
    {declared && list('所选版本声明的模型工具', declared)}
    {applied && list('当前 Host 已应用的模型工具', applied)}
    <p>启用 Host 并重启扩展后，所有智能体的新任务都可使用这些工具。Auto 每次审批（包括读取），Full 免工具审批。</p>
    <p>旧的智能体工具策略（包括 deny）不再生效。要对所有智能体停用，请停用 Host 并重启扩展。</p>
  </div>
}

/** 草稿按配置基线保留；版本或 Schema 变化后由用户按目标契约修正并保存，不自动转换或应用。 */
function ExtensionRow({ extension, busy, save, remove, diagnostic }: {
  extension: ExtensionView; busy: boolean; diagnostic?: string
  save: (extension: ExtensionView, setting: ExtensionSetting, inputs?: Record<string, JsonValue>) => Promise<boolean>
  remove: () => Promise<boolean>
}) {
  const [draft, setDraft] = useState<{ version: string; config: Record<string, JsonValue>; baseline: string }>()
  const [notice, setNotice] = useState('')
  // 只写输入仅留在本次表单内存，与普通配置和高级 JSON 分开，成功后立即清空。
  const [inputs, setInputs] = useState<Record<string, JsonValue>>({})
  const baseline = JSON.stringify(extension.settings ?? null)
  const version = draft?.version ?? extension.settings?.version ?? extension.installed.at(-1)?.version
  const pkg = extension.installed.find((item) => item.version === version)?.package ?? extension.package
  const config = draft?.config ?? extension.settings?.config ?? {}
  const schemaChanged = extension.settings !== undefined && (version !== extension.settings.version || pkg?.keiko.contributes?.configuration?.schemaVersion !== extension.settings.configVersion)
  const stale = draft !== undefined && draft.baseline !== baseline
  const original = extension.settings
  const setting: ExtensionSetting | undefined = version ? { version, enabled: original ? original.enabled : false,
    host: original?.host, client: original?.client,
    ...(pkg?.keiko.contributes?.configuration ? { configVersion: pkg.keiko.contributes.configuration.schemaVersion } : {}), config } : undefined
  const hasHost = pkg && Boolean(resolveExtensionEntry(pkg, 'host'))
  const hasClient = pkg && Boolean(resolveExtensionEntry(pkg, 'client'))
  const latestDigest = extension.installed.find((item) => item.version === version)?.digest
  const clientUpdate = isClientExtensionEnabled(original) && original?.client?.artifactDigest !== latestDigest && hasClient
  const toggleDomain = (domain: 'host' | 'client') => {
    if (!setting) return
    const host = Boolean(hasHost) && isHostExtensionEnabled(setting)
    const client = Boolean(hasClient) && isClientExtensionEnabled(setting)
    void save(extension, { ...setting, enabled: true, host: { enabled: domain === 'host' ? !host : host },
      client: { enabled: domain === 'client' ? !client : client } })
  }
  const saveConfig = async () => {
    if (!setting || stale) return
    if (await save(extension, setting, inputs)) { setDraft(undefined); setInputs({}); setNotice('配置已保存。若 Host 显示需重启扩展，请点击“重启扩展”。') }
  }
  return <article className="my-3 space-y-3 rounded border p-3">
    <h3>{extension.package?.description ?? extension.extensionId}</h3>
    <p className="text-xs text-muted-foreground">{extension.extensionId} · Host {extension.hostStatus === 'registered' ? '待触发' : extension.hostStatus} · Client {extension.clientStatus}{extension.pendingChanges ? ' · 需重启扩展' : ''}</p>
    {[...new Set([extension.hostDiagnostic?.message, extension.clientDiagnostic?.message, diagnostic])].filter(Boolean).map((message) =>
      <p key={message} role="status" className="whitespace-pre-wrap break-words text-xs text-destructive">{message}</p>)}
    <ToolCatalog declared={extension.pendingChanges || draft || !extension.hostTools?.length ? pkg?.keiko.contributes?.tools : undefined}
      applied={extension.hostTools} />
    {setting && <>
      <div className="flex flex-wrap items-center gap-3">
        {hasHost && <Button variant="outline" disabled={busy || Boolean(draft)} onClick={() => toggleDomain('host')}>{isHostExtensionEnabled(setting) ? '停用 Host' : '启用 Host'}</Button>}
        {hasClient && <Button variant="outline" disabled={busy || Boolean(draft)} onClick={() => toggleDomain('client')}>{isClientExtensionEnabled(setting) ? '停用 Client' : '启用 Client'}</Button>}
        {original && (isHostExtensionEnabled(original) || isClientExtensionEnabled(original)) && <Button variant="ghost" disabled={busy}
          onClick={() => void save(extension, { ...original, enabled: false })}>停用整个扩展</Button>}
        <select aria-label="选择扩展版本" disabled={busy} className="h-9 rounded border px-2" value={version} onChange={(event) => { setInputs({}); setDraft({ version: event.target.value, config, baseline: draft?.baseline ?? baseline }) }}>
          {extension.installed.map((item) => <option key={item.digest} value={item.version}>{item.version}</option>)}
        </select>
      </div>
      <ExtensionConfigForm schema={pkg?.keiko.contributes?.configuration?.schema} value={config} onChange={(value) => setDraft({ version: version!, config: value, baseline: draft?.baseline ?? baseline })} disabled={busy} />
      {pkg?.keiko.contributes?.configuration?.inputSchema && <ExtensionConfigForm sensitive idPrefix={`extension-input-${extension.extensionId}`} schema={pkg.keiko.contributes.configuration.inputSchema} value={inputs}
        onChange={(value) => { setInputs(value); setDraft({ version: version!, config, baseline: draft?.baseline ?? baseline }) }} disabled={busy} />}
      <div className="flex flex-wrap gap-3">
        <Button disabled={busy || stale || !draft && !schemaChanged && !clientUpdate && Boolean(extension.settings)} onClick={() => void saveConfig()}>保存配置和版本</Button>
        {draft && <Button variant="ghost" disabled={busy} onClick={() => { setDraft(undefined); setInputs({}) }}>重新载入已保存配置</Button>}
      </div>
      {stale && <p role="alert" className="text-xs text-destructive">配置已在其他位置修改，草稿已保留，请核对后重新载入。</p>}
    </>}
    {notice && <p role="status" className="text-xs">{notice}</p>}
    <Button variant="ghost" disabled={busy} onClick={() => {
      if (window.confirm(`卸载 ${extension.extensionId}？将移除安装产物和启用设置，保留私有数据与密钥。已加载的 Host 扩展可能随共享宿主重启。`)) void remove()
    }}>卸载扩展</Button>
  </article>
}
