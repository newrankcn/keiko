import { useCallback, useEffect, useRef, useState } from 'react'
import {
  BACKUP_LIMITS,
  GATEWAY_ERROR_CODES,
  type BackupRestoreInspection,
  type BackupScope,
  type BackupScopeSummary,
  type BackupStatusResponse,
} from '@keiko/protocol/gateway'
import {
  AlertCircle,
  AlertTriangle,
  Archive,
  CheckCircle2,
  Download,
  FileArchive,
  Loader2,
  RotateCcw,
  ShieldAlert,
  Upload,
  X,
} from 'lucide-react'
import {
  abortBackupUpload,
  applyBackupRestore,
  cancelPendingBackupRestore,
  getBackupStatus,
  inspectBackupRestore,
  isGatewayAuthenticationError,
  uploadBackupArchive,
} from '../../models/gateway/api.js'
import { downloadBackup, formatBackupBytes } from '../../models/gateway/system-backups.js'
import { Button } from '../../ui/button.js'
import { EmptyState } from '../../ui/empty-state.js'
import { Input } from '../../ui/input.js'
import { createUuid } from '../../ui/uuid.js'

const scopeLabels: Record<BackupScope, string> = {
  providers: '提供商',
  extensions: '插件',
  skills: '全局 Skill',
  mcp: 'MCP 服务',
  runtime: '时区与运行限额',
}

/** 用于预检和实际恢复结果。启动时会重新检查同名项。 */
function ScopeSummary({ summary, preview = false }: { summary: BackupScopeSummary; preview?: boolean }) {
  return (
    <div className="space-y-1">
      <p>{preview ? '预计新增' : '已新增'} {summary.added} 项{preview ? '，将跳过' : '，已跳过'} {summary.conflicts.length} 项。</p>
      {summary.conflicts.length > 0 && (
        <details>
          <summary className="cursor-pointer text-muted-foreground">同名项以目标实例为准</summary>
          <ul className="mt-1 max-h-36 list-disc space-y-0.5 overflow-y-auto pl-4">
            {summary.conflicts.map(({ scope, id }) => (
              <li key={scope + '/' + id} className="break-all">{scopeLabels[scope]} · {id}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}

function fileIdentity(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`
}

/** 选择导出范围与加密选项，上传、预检并提交备份恢复。 */
export function BackupSettingsView({ onAuthenticationRequired }: { onAuthenticationRequired: () => void }) {
  const [status, setStatus] = useState<BackupStatusResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [reconnecting, setReconnecting] = useState(false)

  // 导出状态
  const [exportScopes, setExportScopes] = useState<Exclude<BackupScope, 'runtime'>[]>()
  const [enableEncryption, setEnableEncryption] = useState(false)
  const [exportPassphrase, setExportPassphrase] = useState('')
  const [exportConfirm, setExportConfirm] = useState('')
  const [exporting, setExporting] = useState(false)
  const [exportBytes, setExportBytes] = useState(0)
  const [exportError, setExportError] = useState('')
  const [exportSuccess, setExportSuccess] = useState('')
  const exportAbortRef = useRef<AbortController | null>(null)

  // 上传与预检状态
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [uploadedSession, setUploadedSession] = useState<{ uploadId: string; fileKey: string } | null>(null)
  const [restorePassphrase, setRestorePassphrase] = useState('')
  const [restorePhase, setRestorePhase] = useState<'idle' | 'uploading' | 'inspecting' | 'applying'>('idle')
  const [uploadProgress, setUploadProgress] = useState<{ uploaded: number; total: number } | null>(null)
  const [inspection, setInspection] = useState<BackupRestoreInspection | null>(null)
  const [preserveGatewayToken, setPreserveGatewayToken] = useState(true)
  const [restoreError, setRestoreError] = useState('')
  const [cancellingPending, setCancellingPending] = useState(false)
  const restoreAbortRef = useRef<AbortController | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  // 导出菜单展示用户能在 Web 设置中管理的范围。
  const supportedScopes = status?.supportedScopes?.filter((scope) => scope !== 'runtime')
  const selectedScopes = exportScopes?.filter((scope) => supportedScopes?.includes(scope))

  const handleAuthError = useCallback(
    (error: unknown) => {
      if (isGatewayAuthenticationError(error)) onAuthenticationRequired()
    },
    [onAuthenticationRequired],
  )

  const fetchStatus = useCallback(async (signal?: AbortSignal) => {
    const next = await getBackupStatus(signal)
    setStatus(next)
    setLoadError('')
    setReconnecting(false)
    return next
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void fetchStatus(controller.signal)
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setLoadError((error as Error).message)
        handleAuthError(error)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [fetchStatus, handleAuthError])

  // 当存在待重启恢复事务时，定时轮询状态，便于重启后自动感知恢复完成。
  useEffect(() => {
    if (!status?.pendingRestore) return
    const timer = window.setInterval(() => {
      void fetchStatus().catch((error: unknown) => {
        if (isGatewayAuthenticationError(error)) {
          handleAuthError(error)
          return
        }
        setReconnecting(true)
      })
    }, 3000)
    return () => window.clearInterval(timer)
  }, [status?.pendingRestore, fetchStatus, handleAuthError])

  useEffect(() => {
    return () => {
      exportAbortRef.current?.abort()
      restoreAbortRef.current?.abort()
    }
  }, [])

  const handleSelectFile = (file: File | null) => {
    if (uploadedSession) {
      void abortBackupUpload(uploadedSession.uploadId).catch(() => undefined)
      setUploadedSession(null)
    }
    setSelectedFile(file)
    setInspection(null)
    setRestoreError('')
  }

  const handleExport = async () => {
    if (exporting || selectedScopes?.length === 0) return
    setExportError('')
    setExportSuccess('')
    if (enableEncryption) {
      if (exportPassphrase.length < BACKUP_LIMITS.minPassphraseLength) {
        setExportError(`备份口令至少需要 ${BACKUP_LIMITS.minPassphraseLength} 个字符`)
        return
      }
      if (exportPassphrase !== exportConfirm) {
        setExportError('两次输入的备份口令不一致')
        return
      }
    }
    const controller = new AbortController()
    exportAbortRef.current = controller
    setExporting(true)
    setExportBytes(0)
    try {
      const result = await downloadBackup({
        passphrase: enableEncryption ? exportPassphrase : undefined,
        scopes: selectedScopes,
      }, { signal: controller.signal, onProgress: setExportBytes })
      setExportPassphrase('')
      setExportConfirm('')
      setExportSuccess(
        `已导出${enableEncryption ? '加密' : ''}备份 ${result.fileName}（${formatBackupBytes(result.bytes)}）`,
      )
    } catch (error) {
      if (!controller.signal.aborted) {
        setExportError((error as Error).message)
        handleAuthError(error)
      }
    } finally {
      exportAbortRef.current = null
      setExporting(false)
    }
  }

  const handleUploadAndInspect = async () => {
    if (restorePhase !== 'idle') return
    setRestoreError('')
    if (!selectedFile) {
      setRestoreError('请先选择 .keiko-backup 备份文件')
      return
    }
    if (restorePassphrase.length > 0 && restorePassphrase.length < BACKUP_LIMITS.minPassphraseLength) {
      setRestoreError(`备份口令至少需要 ${BACKUP_LIMITS.minPassphraseLength} 个字符；未加密备份请留空`)
      return
    }
    const controller = new AbortController()
    restoreAbortRef.current = controller
    setInspection(null)
    const key = fileIdentity(selectedFile)

    try {
      let uploadId = uploadedSession && uploadedSession.fileKey === key ? uploadedSession.uploadId : null
      if (!uploadId) {
        setRestorePhase('uploading')
        setUploadProgress({ uploaded: 0, total: selectedFile.size })
        const upload = await uploadBackupArchive(selectedFile, selectedFile.name, {
          signal: controller.signal,
          onProgress: (uploaded, total) => setUploadProgress({ uploaded, total }),
        })
        uploadId = upload.uploadId
        setUploadedSession({ uploadId, fileKey: key })
      }
      setRestorePhase('inspecting')
      const result = await inspectBackupRestore(
        {
          uploadId,
          ...(restorePassphrase ? { passphrase: restorePassphrase } : {}),
        },
        controller.signal,
      )
      // 预检成功后服务端已清理原始上传文件。
      setUploadedSession(null)
      setInspection(result)
      setPreserveGatewayToken(result.defaultPreserveGatewayToken)
      setRestorePassphrase('')
    } catch (error) {
      if (!controller.signal.aborted) {
        const code = (error as { code?: string }).code
        // 仅当会话已失效时清除缓存；缺少口令或口令错误时保留 uploadId 便于直接重试。
        if (code === GATEWAY_ERROR_CODES.BACKUP_SESSION_NOT_FOUND) {
          setUploadedSession(null)
        }
        setRestoreError((error as Error).message)
        handleAuthError(error)
      }
    } finally {
      restoreAbortRef.current = null
      setRestorePhase('idle')
      setUploadProgress(null)
    }
  }

  const handleApplyRestore = async () => {
    if (!inspection || !inspection.canApply || restorePhase !== 'idle') return
    const scoped = Boolean(inspection.manifest.scopes)
    const confirmed = window.confirm(scoped
      ? '确认提交恢复吗？重启 Gateway 后将补充所选范围内的配置和文件，同名项以目标实例为准。'
      : '确认提交整机数据恢复吗？\n\n下次重启 Gateway 时将用此备份覆盖当前实例的配置、数据库、智能体、扩展与工作区（旧数据会保留在本地回滚目录 runtime/restore-rollback/）。')
    if (!confirmed) return
    setRestoreError('')
    setRestorePhase('applying')
    try {
      const next = await applyBackupRestore(
        inspection.restoreId,
        scoped ? {} : { preserveGatewayToken },
        `backup-apply-${createUuid()}`,
      )
      setStatus(next)
      setInspection(null)
      setSelectedFile(null)
      setUploadedSession(null)
      if (fileInputRef.current) fileInputRef.current.value = ''
    } catch (error) {
      setRestoreError((error as Error).message)
      handleAuthError(error)
    } finally {
      setRestorePhase('idle')
    }
  }

  const handleCancelPending = async () => {
    if (cancellingPending) return
    setCancellingPending(true)
    setRestoreError('')
    try {
      const next = await cancelPendingBackupRestore()
      setStatus(next)
    } catch (error) {
      setRestoreError((error as Error).message)
      handleAuthError(error)
    } finally {
      setCancellingPending(false)
    }
  }

  if (loading) {
    return (
      <div className="flex flex-1 items-center justify-center gap-2 text-sm text-muted-foreground" role="status">
        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
        正在加载备份状态…
      </div>
    )
  }

  if (!status) {
    return (
      <EmptyState
        className="flex-1"
        icon={Archive}
        title="数据备份暂不可用"
        description={loadError}
        action={
          <Button type="button" variant="outline" onClick={() => { setLoading(true); void fetchStatus().finally(() => setLoading(false)) }}>
            重新加载
          </Button>
        }
      />
    )
  }

  const pending = status.pendingRestore
  const lastResult = status.lastResult
  const desktop = status.runtimeMode === 'desktop'
  const restoreBusy = restorePhase !== 'idle'
  const hasCachedUpload = Boolean(selectedFile && uploadedSession && uploadedSession.fileKey === fileIdentity(selectedFile))
  const uploadPercent = uploadProgress && uploadProgress.total > 0
    ? Math.min(100, Math.round((uploadProgress.uploaded / uploadProgress.total) * 100))
    : 0

  return (
    <div className="min-w-0 flex-1 overflow-y-auto">
      <div className="border-b border-border px-6 py-4">
        <h1 className="text-[15px] font-semibold">数据备份</h1>
        <p className="mt-1 text-[12px] text-muted-foreground">
          备份全部数据，或为新实例导出所需的配置和资源。
        </p>
      </div>

      <div className="mx-auto w-full max-w-3xl space-y-5 p-6">
        {/* 卡片 1：导出备份（主操作按钮位于可选加密上方） */}
        <section className="space-y-4 rounded-lg border border-border bg-card p-5" aria-labelledby="backup-export-heading">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <h2 id="backup-export-heading" className="text-[14px] font-semibold">导出备份</h2>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button type="button" className="gap-2" disabled={exporting || selectedScopes?.length === 0} onClick={() => { void handleExport() }}>
                {exporting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Download className="h-4 w-4" aria-hidden="true" />}
                {exporting
                  ? `正在导出（${formatBackupBytes(exportBytes)}）…`
                  : enableEncryption
                    ? '导出加密备份'
                    : '导出备份'}
              </Button>
              {exporting && (
                <Button type="button" variant="outline" onClick={() => exportAbortRef.current?.abort()}>
                  取消
                </Button>
              )}
            </div>
          </div>

          {(Boolean(supportedScopes?.length) || exportScopes !== undefined) && (
            <fieldset className="space-y-2" disabled={exporting}>
              <legend className="text-[12px] font-medium">备份范围</legend>
              <div className="flex flex-wrap gap-x-4 gap-y-2 text-[12px]">
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={selectedScopes === undefined}
                    onChange={(event) => { setExportScopes(event.target.checked ? undefined : []) }}
                  />
                  全部数据
                </label>
                {supportedScopes?.map((scope) => (
                  <label key={scope} className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={selectedScopes?.includes(scope) ?? false}
                      onChange={(event) => {
                        const current = selectedScopes ?? []
                        setExportScopes(event.target.checked ? [...current, scope] : current.filter((item) => item !== scope))
                      }}
                    />
                    {scopeLabels[scope]}
                  </label>
                ))}
              </div>
              <p className="text-[12px] text-muted-foreground">
                {selectedScopes?.length === 0
                  ? '请选择全部数据或至少一个项目。'
                  : selectedScopes
                    ? <>
                        仅导出勾选项。
                        {selectedScopes.some((scope) => scope === 'providers' || scope === 'extensions' || scope === 'mcp') && '独立管理的凭据在目标实例补填。'}
                      </>
                    : '包含配置、凭据、保险库、数据库、智能体和受管工作区等可迁移数据。'}
              </p>
            </fieldset>
          )}

          <div className="space-y-3 border-t border-border pt-4">
            <label className="flex cursor-pointer items-start gap-2 text-[12px]">
              <input
                type="checkbox"
                checked={enableEncryption}
                disabled={exporting}
                onChange={(event) => {
                  setEnableEncryption(event.target.checked)
                  setExportError('')
                  if (!event.target.checked) {
                    setExportPassphrase('')
                    setExportConfirm('')
                  }
                }}
                className="mt-0.5"
              />
              <span>
                <span className="font-medium text-foreground">使用口令加密备份（可选）</span>
                <span className="block text-muted-foreground">
                  {enableEncryption
                    ? '服务端不会保存备份口令，请妥善保管，遗忘将无法恢复。'
                    : selectedScopes
                      ? '备份可能含内部地址或自定义文件，请妥善保管。'
                      : '未加密备份包含明文凭据（如 API Key、渠道与扩展凭据），请仅在可信环境保存或传输。'}
                </span>
              </span>
            </label>

            {enableEncryption && (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label htmlFor="backup-export-passphrase" className="block text-[12px] font-medium">
                    备份口令（至少 {BACKUP_LIMITS.minPassphraseLength} 位）
                  </label>
                  <Input
                    id="backup-export-passphrase"
                    type="password"
                    autoComplete="new-password"
                    placeholder="请设置备份加密口令"
                    value={exportPassphrase}
                    disabled={exporting}
                    onChange={(event) => setExportPassphrase(event.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="backup-export-confirm" className="block text-[12px] font-medium">
                    确认备份口令
                  </label>
                  <Input
                    id="backup-export-confirm"
                    type="password"
                    autoComplete="new-password"
                    placeholder="请再次输入口令"
                    value={exportConfirm}
                    disabled={exporting}
                    onChange={(event) => setExportConfirm(event.target.value)}
                  />
                </div>
              </div>
            )}
          </div>

          {exportError && (
            <div className="flex items-start gap-2 rounded-md bg-destructive/10 p-3 text-[12px] text-destructive" role="alert">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{exportError}</span>
            </div>
          )}
          {exportSuccess && (
            <div className="flex items-center gap-2 rounded-md bg-emerald-500/10 p-3 text-[12px] text-emerald-700 dark:text-emerald-400" role="status">
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{exportSuccess}</span>
            </div>
          )}
        </section>

        {/* 上传与恢复 */}
        <section className="space-y-4 rounded-lg border border-border bg-card p-5" aria-labelledby="backup-restore-heading">
          <div>
            <h2 id="backup-restore-heading" className="text-[14px] font-semibold">导入并恢复备份</h2>
            <p className="mt-1 text-[12px] text-muted-foreground">
              上传 <code className="font-mono">.keiko-backup</code> 文件，查看预检结果，确认后重启生效。
            </p>
          </div>

          <div className="space-y-3">
            <div className="space-y-1.5">
              <span className="block text-[12px] font-medium">选择备份文件</span>
              <input
                ref={fileInputRef}
                type="file"
                accept=".keiko-backup,application/octet-stream"
                className="hidden"
                disabled={restoreBusy}
                onChange={(event) => {
                  handleSelectFile(event.target.files?.[0] ?? null)
                  event.target.value = ''
                }}
              />
              <div
                role="button"
                tabIndex={restoreBusy ? -1 : 0}
                aria-disabled={restoreBusy}
                onClick={() => { if (!restoreBusy) fileInputRef.current?.click() }}
                onKeyDown={(event) => {
                  if (!restoreBusy && (event.key === 'Enter' || event.key === ' ')) {
                    event.preventDefault()
                    fileInputRef.current?.click()
                  }
                }}
                onDragOver={(event) => { event.preventDefault(); if (!restoreBusy) setDragOver(true) }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(event) => {
                  event.preventDefault()
                  setDragOver(false)
                  if (!restoreBusy) handleSelectFile(event.dataTransfer.files?.[0] ?? null)
                }}
                className={`flex items-center justify-between gap-3 rounded-lg border border-dashed px-4 py-3.5 transition-colors ${
                  restoreBusy
                    ? 'cursor-not-allowed border-border bg-secondary/30 opacity-60'
                    : dragOver
                      ? 'cursor-pointer border-primary bg-primary/5'
                      : 'cursor-pointer border-border bg-background/60 hover:border-primary/60 hover:bg-secondary/30'
                }`}
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-secondary text-foreground">
                    {selectedFile ? <FileArchive className="h-4 w-4" aria-hidden="true" /> : <Upload className="h-4 w-4" aria-hidden="true" />}
                  </div>
                  <div className="min-w-0">
                    <p className="truncate text-[13px] font-medium text-foreground">
                      {selectedFile ? selectedFile.name : '点击选择或拖拽 .keiko-backup 文件到此处'}
                    </p>
                    <p className="text-[12px] text-muted-foreground">
                      {selectedFile
                        ? `${formatBackupBytes(selectedFile.size)}${hasCachedUpload ? ' · 已上传，可直接重新校验' : ' · 将自动分片上传'}`
                        : '支持未加密与口令加密备份，最大 8 GiB'}
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={restoreBusy}
                  onClick={(event) => {
                    event.stopPropagation()
                    fileInputRef.current?.click()
                  }}
                >
                  {selectedFile ? '更换文件' : '选择文件'}
                </Button>
              </div>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="backup-restore-passphrase" className="block text-[12px] font-medium">
                备份口令（可选，仅加密备份需要）
              </label>
              <Input
                id="backup-restore-passphrase"
                type="password"
                autoComplete="current-password"
                placeholder="未加密备份可留空；加密备份请输入导出时设置的口令"
                value={restorePassphrase}
                disabled={restoreBusy}
                onChange={(event) => setRestorePassphrase(event.target.value)}
              />
            </div>

            {restorePhase === 'uploading' && uploadProgress && (
              <div className="space-y-1.5" role="status">
                <div className="flex justify-between text-[12px] text-muted-foreground">
                  <span>正在分片上传备份…</span>
                  <span>
                    {uploadPercent}%（{formatBackupBytes(uploadProgress.uploaded)} / {formatBackupBytes(uploadProgress.total)}）
                  </span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-secondary">
                  <div className="h-full bg-primary transition-all" style={{ width: `${uploadPercent}%` }} />
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant={selectedFile ? 'default' : 'outline'}
                className="gap-2"
                disabled={restoreBusy || !selectedFile}
                onClick={() => { void handleUploadAndInspect() }}
              >
                {restorePhase === 'uploading' || restorePhase === 'inspecting'
                  ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  : <Upload className="h-4 w-4" aria-hidden="true" />}
                {restorePhase === 'uploading'
                  ? '正在上传…'
                  : restorePhase === 'inspecting'
                    ? '正在校验归档…'
                    : hasCachedUpload
                      ? '重新校验归档'
                      : '上传并预检'}
              </Button>
              {(restorePhase === 'uploading' || restorePhase === 'inspecting') && (
                <Button type="button" variant="ghost" size="sm" onClick={() => restoreAbortRef.current?.abort()}>
                  <X className="mr-1 h-3.5 w-3.5" />
                  取消
                </Button>
              )}
            </div>
          </div>

          {restoreError && (
            <div className="flex items-start gap-2 rounded-md bg-destructive/10 p-3 text-[12px] text-destructive" role="alert">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{restoreError}</span>
            </div>
          )}

          {/* 预检摘要与确认恢复面板 */}
          {inspection && (
            <div className="space-y-4 rounded-md border border-border bg-secondary/40 p-4 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-[13px] font-medium">
                  {inspection.canApply
                    ? <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                    : <ShieldAlert className="h-4 w-4 text-destructive" aria-hidden="true" />}
                  {inspection.canApply ? '归档完整性预检通过' : '预检未通过，不能恢复'}
                </span>
                <span className="text-muted-foreground">
                  {inspection.encrypted ? '已加密' : '未加密'} · 源版本{' '}
                  <span className="font-mono text-foreground">{inspection.manifest.keikoVersion}</span>
                </span>
              </div>

              <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-3">
                <div className="col-span-2 sm:col-span-3">
                  <dt className="text-muted-foreground">备份范围</dt>
                  <dd>{inspection.manifest.scopes?.map((scope) => scopeLabels[scope]).join('、') ?? '全部数据'}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">备份时间</dt>
                  <dd>{new Date(inspection.manifest.createdAt).toLocaleString()}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">来源平台</dt>
                  <dd className="font-mono">{inspection.manifest.sourcePlatform}/{inspection.manifest.sourceArch}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">资产规模</dt>
                  <dd>{inspection.manifest.counts.files} 文件 / {formatBackupBytes(inspection.manifest.counts.bytes)}</dd>
                </div>
                {!inspection.manifest.scopes && (
                  <div>
                    <dt className="text-muted-foreground">智能体数</dt>
                    <dd>{inspection.manifest.counts.agents}</dd>
                  </div>
                )}
                <div>
                  <dt className="text-muted-foreground">扩展数</dt>
                  <dd>{inspection.manifest.counts.extensions}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">附加项</dt>
                  <dd>
                    {[
                      inspection.manifest.counts.hasVault ? '保险库' : null,
                      inspection.manifest.counts.hasTelemetry ? '观测库' : null,
                      inspection.manifest.includesGlobalSkills ? '全局技能' : null,
                    ].filter(Boolean).join('、') || '无'}
                  </dd>
                </div>
              </dl>

              {inspection.scopeSummary && <ScopeSummary summary={inspection.scopeSummary} preview />}

              {inspection.blockers.length > 0 && (
                <div className="space-y-1 rounded-md bg-destructive/10 p-3 text-destructive">
                  <p className="font-medium">阻断项：</p>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {inspection.blockers.map((item, idx) => <li key={idx}>{item}</li>)}
                  </ul>
                </div>
              )}

              {inspection.warnings.length > 0 && (
                <div className="space-y-1 rounded-md bg-amber-500/10 p-3 text-amber-800 dark:text-amber-300">
                  <p className="font-medium">注意事项（{inspection.warnings.length}）：</p>
                  <ul className="list-disc space-y-0.5 pl-4">
                    {inspection.warnings.slice(0, 10).map((item, idx) => (
                      <li key={idx}>
                        {item.path ? <span className="font-mono">{item.path}：</span> : null}
                        {item.message}
                      </li>
                    ))}
                    {inspection.warnings.length > 10 && (
                      <li>另有 {inspection.warnings.length - 10} 条注意事项</li>
                    )}
                  </ul>
                </div>
              )}

              {inspection.canApply && (
                <div className="space-y-3 border-t border-border pt-3">
                  {!inspection.manifest.scopes && (
                    <label className="flex cursor-pointer items-start gap-2 text-[12px]">
                      <input
                        type="checkbox"
                        checked={preserveGatewayToken}
                        onChange={(event) => setPreserveGatewayToken(event.target.checked)}
                        className="mt-0.5"
                      />
                      <span>
                        <span className="font-medium text-foreground">保留当前设备的 Gateway 访问 Token（推荐）</span>
                        <span className="block text-muted-foreground">
                          恢复重启后当前浏览器可直接继续连接；取消勾选则会替换为备份源设备的 Token。
                        </span>
                      </span>
                    </label>
                  )}

                  <Button
                    type="button"
                    variant={inspection.manifest.scopes ? 'default' : 'destructive'}
                    className="gap-2"
                    disabled={restoreBusy}
                    onClick={() => { void handleApplyRestore() }}
                  >
                    {restorePhase === 'applying' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                    {restorePhase === 'applying' ? '正在提交恢复…' : '确认提交恢复（重启后生效）'}
                  </Button>
                </div>
              )}
            </div>
          )}
        </section>

        {/* 操作区下方：待重启生效提醒 */}
        {pending && (
          <section className="space-y-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-[13px]" role="status">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-medium text-foreground">
                {reconnecting
                  ? <Loader2 className="h-4 w-4 animate-spin text-amber-600" aria-hidden="true" />
                  : <AlertTriangle className="h-4 w-4 text-amber-600" aria-hidden="true" />}
                {reconnecting ? '正在等待服务重新启动并重连…' : '已提交恢复，重启后自动生效'}
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={cancellingPending || reconnecting}
                onClick={() => { void handleCancelPending() }}
              >
                {cancellingPending ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="mr-1.5 h-3.5 w-3.5" />}
                撤销本次恢复
              </Button>
            </div>
            <p className="text-[12px] text-muted-foreground">
              来源备份版本 <span className="font-mono text-foreground">{pending.sourceVersion}</span>（创建于{' '}
              {new Date(pending.sourceCreatedAt).toLocaleString()}）。
              {pending.scopes
                ? '将恢复 ' + pending.scopes.map((scope) => scopeLabels[scope]).join('、') + '。'
                : pending.preserveGatewayToken ? '将保留当前设备的 Gateway 访问 Token。' : '将同时覆盖 Gateway 访问 Token。'}
            </p>
            <p className="text-[12px] text-foreground">
              {desktop
                ? '请退出并重新打开 Keiko 桌面应用，系统会在启动初始化阶段自动完成数据切换。'
                : '请重启 Gateway 服务（例如在终端执行 keiko gateway restart，或重启容器/进程），页面将自动检测并重连。'}
            </p>
          </section>
        )}

        {/* 操作区下方：最近一次启动期恢复结果 */}
        {!pending && lastResult && (
          <section
            className={`space-y-2 rounded-lg border p-4 text-[12px] ${
              lastResult.status === 'succeeded'
                ? 'border-emerald-500/30 bg-emerald-500/5'
                : 'border-destructive/40 bg-destructive/10'
            }`}
            role="status"
          >
            <div className="flex items-center gap-2 text-[13px] font-medium">
              {lastResult.status === 'succeeded'
                ? <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden="true" />
                : <AlertCircle className="h-4 w-4 text-destructive" aria-hidden="true" />}
              {lastResult.status === 'succeeded' ? '最近一次恢复已完成' : '最近一次恢复失败'}
            </div>
            <p className="text-muted-foreground">
              执行时间：{new Date(lastResult.appliedAt).toLocaleString()}；来源版本：
              <span className="font-mono"> {lastResult.sourceVersion}</span>
            </p>
            {lastResult.scopeSummary && <ScopeSummary summary={lastResult.scopeSummary} />}
            {lastResult.scopeSummary && lastResult.scopeSummary.added > 0 && lastResult.scopes?.some((scope) => scope === 'providers' || scope === 'extensions' || scope === 'mcp') && (
              <p className="text-muted-foreground">请在相应的设置页补填凭据，并按需启用新导入的插件和 MCP 服务。</p>
            )}
            {lastResult.errorMessage && <p className="text-destructive">{lastResult.errorMessage}</p>}
            {lastResult.rollbackDirectory && (
              <p className="break-all text-muted-foreground">
                原数据备份目录：<span className="font-mono">{lastResult.rollbackDirectory}</span>
              </p>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
