import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { parseGatewayAccessSettings } from '@keiko/protocol/gateway'
import type { GatewayAccessView } from '@keiko/protocol/gateway'
import { getGatewayAccess, isGatewayAuthenticationError, updateGatewayAccess } from '../../models/gateway/api.js'
import { isVersionConflictError } from '../../models/gateway/version-conflict.js'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'
import { VersionConflictBanner } from '../../ui/version-conflict-banner.js'

/** 显示网络配置的保存与生效快照；提交期间不改当前连接，版本冲突时保留草稿。 */
export function GatewayAccessCard({ canEdit, onAuthenticationRequired }: {
  canEdit: boolean
  onAuthenticationRequired: () => void
}) {
  const [view, setView] = useState<GatewayAccessView>()
  const [draft, setDraft] = useState<string>()
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [saving, setSaving] = useState(false)
  const load = useCallback(async (signal?: AbortSignal) => {
    setError('')
    try {
      const result = await getGatewayAccess(signal)
      if (signal?.aborted) return
      setView(result)
      setConflict(false)
    } catch (cause) {
      if (signal?.aborted) return
      setError((cause as Error).message)
      if (isGatewayAuthenticationError(cause)) onAuthenticationRequired()
    }
  }, [onAuthenticationRequired])

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  const text = draft ?? view?.saved.publicUrl ?? ''
  let proposed: { publicUrl: string | null; basePath: string } | undefined
  if (view) {
    try {
      const parsed = parseGatewayAccessSettings({ publicUrl: text.trim() || undefined, basePath: view.saved.explicitBasePath ?? undefined })
      proposed = { publicUrl: parsed.publicUrl ?? null, basePath: parsed.basePath ?? '/' }
    } catch { /* 保存前提示不符合对外地址或显式路径规则。 */ }
  }
  const editable = canEdit && !view?.managed
  const dirty = proposed !== undefined && proposed.publicUrl !== view?.saved.publicUrl

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!view || !editable || !proposed || !dirty || saving || conflict) return
    setSaving(true)
    setError('')
    try {
      setView(await updateGatewayAccess({ publicUrl: proposed.publicUrl }, view.revision))
      setDraft(undefined)
    } catch (cause) {
      if (isVersionConflictError(cause)) setConflict(true)
      else setError((cause as Error).message)
      if (isGatewayAuthenticationError(cause)) onAuthenticationRequired()
    } finally { setSaving(false) }
  }

  const host = view?.effective.host
  const listener = host?.includes(':') ? `[${host}]` : host
  return (
    <section className="space-y-4 rounded-2xl border border-border bg-card p-5 shadow-[var(--shadow-keiko-sm)]" aria-labelledby="system-network-access-heading">
      <div>
        <h2 id="system-network-access-heading" className="text-[14px] font-semibold">网络访问</h2>
        <p className="mt-1 text-xs leading-5 text-muted-foreground">对外访问地址供反向代理部署及 OAuth 回调使用，不改变本机监听地址。保存后重启 Gateway 生效。</p>
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      {conflict && <VersionConflictBanner disabled={saving} onRefresh={() => load()} />}
      {!view ? (error
        ? <Button type="button" variant="outline" size="sm" onClick={() => { void load() }}>重新加载</Button>
        : <p role="status" className="text-xs text-muted-foreground">正在加载网络访问设置…</p>
      ) : (
        <>
          <dl className="grid gap-2 text-xs sm:grid-cols-[auto_1fr]">
            <dt className="text-muted-foreground">当前对外地址</dt><dd className="break-all font-mono">{view.effective.publicUrl ?? '未设置'}</dd>
            <dt className="text-muted-foreground">当前挂载路径</dt><dd className="break-all font-mono">{view.effective.basePath}</dd>
            <dt className="text-muted-foreground">实际监听</dt><dd className="break-all font-mono">{listener}:{view.effective.port}</dd>
          </dl>
          {view.restartRequired && (
            <p role="status" className="break-all text-xs text-amber-700 dark:text-amber-400">
              待重启：已保存 {view.saved.publicUrl ?? '未设置对外地址'}，下次启动的挂载路径为 {view.saved.basePath}。
            </p>
          )}
          <form className="space-y-2" onSubmit={(event) => { void save(event) }}>
            <label htmlFor="system-gateway-public-url" className="block text-xs font-medium">对外访问地址</label>
            <Input id="system-gateway-public-url" inputMode="url" autoComplete="off" spellCheck={false}
              placeholder="https://tools.example.com/keiko" value={text} readOnly={!editable} disabled={saving}
              aria-invalid={!proposed} aria-describedby="system-gateway-public-url-help"
              onChange={(event) => setDraft(event.target.value)} />
            <p id="system-gateway-public-url-help" className="text-xs leading-5 text-muted-foreground">
              {view.managed ? '此配置由宿主管理。' : !canEdit ? '仅管理员可以修改。' : '留空可清除对外地址。未显式配置 basePath 时，挂载路径跟随对外地址；清空后回到根路径。'}
            </p>
            {!proposed && <p className="text-xs text-destructive">请填写有效的 HTTP(S) 地址，不含凭据、查询或片段。{view.saved.explicitBasePath && `路径必须与 ${view.saved.explicitBasePath} 一致。`}</p>}
            {dirty && proposed && proposed.basePath !== view.effective.basePath && (
              <p className="break-all text-xs text-amber-700 dark:text-amber-400">
                重启后挂载路径将变为 {proposed.basePath}{proposed.publicUrl ? `，新入口为 ${proposed.publicUrl}/` : ''}。请同步调整反向代理和已登记的回调地址。
              </p>
            )}
            {editable && <Button type="submit" size="sm" disabled={!dirty || saving || conflict}>{saving ? '保存中…' : '保存地址'}</Button>}
          </form>
        </>
      )}
    </section>
  )
}
