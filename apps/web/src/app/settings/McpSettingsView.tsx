import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { createUuid } from '../../ui/uuid.js'
import type {
  McpOAuthFlowView,
  McpServerView,
  UpdateMcpServerInput,
} from '@keiko/protocol/gateway'
import type {
  McpOAuthStateSummary,
  McpOAuthTransportConfig,
  McpProtocolMode,
  McpToolDescriptor,
  McpTransportConfig,
} from '@keiko/protocol/domain'
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  Globe,
  KeyRound,
  LogOut,
  Pencil,
  Plus,
  Power,
  RefreshCw,
  Server,
  ShieldCheck,
  Terminal,
  TestTube2,
  Trash2,
} from 'lucide-react'
import { Button } from '../../ui/button.js'
import { isVersionConflictError, notifyVersionConflict } from '../../models/gateway/version-conflict.js'
import { Input } from '../../ui/input.js'
import { IconButton } from '../../ui/icon-button.js'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog.js'
import {
  createMcpServer,
  deleteMcpServer,
  disconnectMcpOAuth,
  discoverMcpTools,
  listMcpServers,
  listMcpTools,
  reloadMcpServers,
  startMcpOAuth,
  testMcpServer,
  updateMcpServer,
} from '../../models/gateway/api.js'
import { McpOAuthDialog } from './McpOAuthDialog.js'
import { toast } from 'sonner'

export interface McpSettingsViewProps {
  searchQuery?: string
}

type TransportType = McpTransportConfig['type']

/** MCP 环境变量或请求头键值对配置项 */
interface McpVariableItem {
  id: string
  key: string
  value: string
  isExisting?: boolean
  showPlaintext?: boolean
}

export type McpServerEditor =
  | { mode: 'create' }
  | { mode: 'edit'; server: McpServerView }

async function copyOAuthRedirectUrl(url: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(url)
    toast.success('回调 URI 已复制')
  } catch { toast.error('复制失败，请手动选中地址复制') }
}

/**
 * MCP 服务管理视图（三栏设计规范）
 *
 * 中间栏：MCP Server 列表（支持搜索、状态卡片、快捷编辑/删除、新增）
 * 右侧主区域：选中 Server 的运行状态指标、传输配置概览、凭据操作与 Tool Catalog
 */
export function McpSettingsView({ searchQuery = '' }: McpSettingsViewProps) {
  const [servers, setServers] = useState<McpServerView[]>([])
  const [selectedId, setSelectedId] = useState<string>()
  const [tools, setTools] = useState<McpToolDescriptor[]>([])
  const [busy, setBusy] = useState(false)
  const [reloading, setReloading] = useState(false)
  const [serverEditor, setServerEditor] = useState<McpServerEditor | null>(null)
  const [oauthSession, setOauthSession] = useState<{ server: McpServerView; flow: McpOAuthFlowView } | null>(null)

  const selected = useMemo(
    () => servers.find((server) => server.id === selectedId) ?? servers[0],
    [servers, selectedId],
  )
  const publicOAuthRedirectUrl = selected?.publicOAuthRedirectUrl

  const refreshServers = useCallback(async () => {
    const loaded = await listMcpServers()
    setServers(loaded)
    setSelectedId((current) =>
      current && loaded.some((server) => server.id === current) ? current : loaded[0]?.id,
    )
  }, [])

  useEffect(() => {
    refreshServers().catch((error) => toast.error(error.message))
  }, [refreshServers])

  useEffect(() => {
    let cancelled = false
    if (!selected) {
      setTools([])
      return
    }
    listMcpTools(selected.id)
      .then((result) => {
        if (!cancelled) setTools(result.tools)
      })
      .catch(() => {
        if (!cancelled) setTools([])
      })
    return () => {
      cancelled = true
    }
  }, [selected])

  const filteredServers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return servers
    return servers.filter(
      (s) =>
        s.name.toLowerCase().includes(q) ||
        s.id.toLowerCase().includes(q) ||
        s.transport.type.toLowerCase().includes(q),
    )
  }, [servers, searchQuery])

  /** 执行操作期间维护设置页的忙碌状态，失败时提示并重新加载服务列表。 */
  const runBusy = useCallback(async (operation: () => Promise<void>) => {
    setBusy(true)
    try {
      await operation()
    } catch (error) {
      const code = (error as { code?: string }).code
      const raw = error instanceof Error ? error.message : String(error)
      toast.error(formatMcpErrorMessage(raw, code))
      await refreshServers().catch(() => undefined)
    } finally {
      setBusy(false)
    }
  }, [refreshServers])

  const handleServerSaved = useCallback((server: McpServerView) => {
    setServers((current) => {
      const index = current.findIndex((item) => item.id === server.id)
      if (index < 0) return [...current, server]
      const next = [...current]
      next[index] = server
      return next
    })
    setSelectedId(server.id)
  }, [])

  /** 从磁盘 mcp.json 显式重载配置，保留仍有权限的选中项并反馈变更与部分失败。 */
  const reloadFromDisk = useCallback(async () => {
    setReloading(true)
    try {
      await runBusy(async () => {
        const result = await reloadMcpServers()
        setServers(result.servers)
        setSelectedId((current) =>
          current && result.servers.some((server) => server.id === current) ? current : result.servers[0]?.id,
        )
        setOauthSession((current) =>
          current && result.servers.some((server) => server.id === current.server.id) ? current : null,
        )
        const changes = [
          result.added.length > 0 ? `新增 ${result.added.length}` : undefined,
          result.updated.length > 0 ? `更新 ${result.updated.length}` : undefined,
          result.removed.length > 0 ? `移除 ${result.removed.length}` : undefined,
        ].filter((item): item is string => item !== undefined)
        toast.success(changes.length > 0 ? `已重载 mcp.json：${changes.join('、')}` : '已重载 mcp.json，配置无变化')
        if (result.failures.length > 0) {
          const detail = result.failures.map((failure) => `${failure.serverId}：${failure.error}`).join('；')
          toast.warning(`配置已重载，但部分服务清理或探测失败：${detail}`)
        }
      })
    } finally {
      setReloading(false)
    }
  }, [runBusy])

  const startOAuth = useCallback(async (target: McpServerView) => {
    await runBusy(async () => {
      const result = await startMcpOAuth(target.id)
      handleServerSaved(result.server)
      if (result.kind === 'authorized') {
        toast.success('OAuth 令牌已自动刷新')
        try {
          const discovered = await discoverMcpTools(target.id)
          setTools(discovered.tools)
          await refreshServers()
        } catch {
          await refreshServers()
        }
        return
      }
      if (result.flow) {
        if (result.flow.authorizationUrl) {
          window.open(result.flow.authorizationUrl, '_blank', 'noopener,noreferrer')
        }
        setOauthSession({ server: result.server, flow: result.flow })
      }
    })
  }, [handleServerSaved, refreshServers, runBusy])

  const handleOAuthCompleted = useCallback(async (authorizedServer: McpServerView) => {
    setOauthSession(null)
    handleServerSaved(authorizedServer)
    toast.success(`「${authorizedServer.id}」OAuth 授权成功`)
    try {
      const discovered = await discoverMcpTools(authorizedServer.id)
      setTools(discovered.tools)
      await refreshServers()
      if (discovered.warnings.length > 0) {
        toast.warning(`已发现 ${discovered.tools.length} 个 Tool，存在告警`)
      } else {
        toast.success(`已自动发现 ${discovered.tools.length} 个 Tool`)
      }
    } catch (error) {
      await refreshServers().catch(() => undefined)
      const message = error instanceof Error ? error.message : String(error)
      toast.warning(`OAuth 已授权，但自动探测 Tool 失败：${formatMcpErrorMessage(message)}`)
    }
  }, [handleServerSaved, refreshServers])

  const disconnectOAuth = async () => {
    if (!selected) return
    if (!window.confirm(`确认断开「${selected.id}」的 OAuth 授权？本地保存的令牌将被清除，需重新授权后才可继续调用。`)) return
    await runBusy(async () => {
      const result = await disconnectMcpOAuth(selected.id)
      handleServerSaved(result.server)
      toast.success('OAuth 授权已断开')
    })
  }

  const clearCredentials = async () => {
    if (!selected) return
    if (!window.confirm('确认清除此服务的所有已保存凭据？')) return
    await runBusy(async () => {
      const updated = await updateMcpServer(selected.id, {
        expectedVersion: selected.version,
        credentials: null,
      })
      handleServerSaved(updated)
      toast.success('凭据已清除')
    })
  }

  const testConnection = async () => {
    if (!selected) return
    await runBusy(async () => {
      const result = await testMcpServer(selected.id)
      toast.success(`连接成功（协议版本 ${result.protocolVersion}）`)
      await refreshServers()
    })
  }

  const discover = async () => {
    if (!selected) return
    await runBusy(async () => {
      const result = await discoverMcpTools(selected.id)
      setTools(result.tools)
      await refreshServers()
      if (result.warnings.length > 0) {
        toast.warning(`已发现 ${result.tools.length} 个 Tool，存在告警`)
      } else {
        toast.success(`已发现 ${result.tools.length} 个 Tool`)
      }
    })
  }

  const toggle = async () => {
    if (!selected) return
    if (
      selected.enabled &&
      !window.confirm('禁用后，尚未发送的 MCP 调用会立即被拒绝。确认禁用？')
    )
      return

    await runBusy(async () => {
      let currentTarget = selected

      // 若处于未启用状态且尚未完成 Tool 探测或配置已失效，启用时自动先行探测刷新
      if (!selected.enabled && selected.catalogStatus !== 'fresh') {
        toast.info('启用前需要探测 Tool 目录，正在连接并刷新...')
        const discResult = await discoverMcpTools(selected.id)
        setTools(discResult.tools)
        if (discResult.warnings.length > 0) {
          toast.warning(`Tool 探测完成（发现 ${discResult.tools.length} 个 Tool），存在告警`)
        } else {
          toast.success(`Tool 探测成功（发现 ${discResult.tools.length} 个 Tool）`)
        }

        const reloaded = await listMcpServers()
        setServers(reloaded)
        const updatedTarget = reloaded.find((s) => s.id === selected.id)
        if (updatedTarget) {
          currentTarget = updatedTarget
        }
      }

      const updated = await updateMcpServer(currentTarget.id, {
        expectedVersion: currentTarget.version,
        enabled: !selected.enabled,
      })
      handleServerSaved(updated)
      toast.success(updated.enabled ? 'MCP 服务已启用' : 'MCP 服务已禁用')
    })
  }

  const remove = async (serverToRemove: McpServerView) => {
    if (!window.confirm(`确认删除「${serverToRemove.name}」？此操作将清理 Server 配置与 Tool 缓存。`))
      return
    await runBusy(async () => {
      await deleteMcpServer(serverToRemove.id, serverToRemove.version)
      setServers((items) => items.filter((item) => item.id !== serverToRemove.id))
      if (selectedId === serverToRemove.id) {
        setSelectedId(undefined)
      }
      toast.success(`已删除「${serverToRemove.name}」`)
    })
  }

  const selectedCredentialKeys = selected
    ? selected.transport.type === 'stdio'
      ? selected.transport.environmentKeys
      : selected.transport.headerKeys
    : []

  return (
    <div className="flex h-full min-h-0 flex-1 overflow-hidden bg-background">
      {/* 中间栏：MCP Server 列表 */}
      <div className="flex w-[310px] shrink-0 flex-col border-r border-border bg-card/60">
        <div className="flex h-[48px] shrink-0 items-center justify-between border-b border-border px-4">
          <span className="text-[14px] font-semibold text-foreground">MCP 服务</span>
          <div className="flex items-center gap-1">
            <IconButton
              aria-label="从 mcp.json 重载配置"
              tooltip="从 mcp.json 重载配置"
              size="icon-sm"
              disabled={busy}
              onClick={() => void reloadFromDisk()}
            >
              <RefreshCw className={`h-4 w-4 ${reloading ? 'animate-spin' : ''}`} />
            </IconButton>
            <IconButton
              aria-label="新增 MCP Server"
              tooltip="新增 MCP Server"
              size="icon-sm"
              onClick={() => setServerEditor({ mode: 'create' })}
            >
              <Plus className="h-4 w-4" />
            </IconButton>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2 space-y-1">
          {filteredServers.length === 0 ? (
            <div className="p-4 text-center">
              <p className="text-[12px] text-muted-foreground">
                {searchQuery ? '未找到匹配的 MCP 服务' : '暂无 MCP Server'}
              </p>
              {!searchQuery && (
                <button
                  type="button"
                  className="mt-3 flex h-16 w-full items-center justify-center gap-2 rounded-lg border border-dashed border-border text-[12px] text-muted-foreground transition hover:bg-accent/60"
                  onClick={() => setServerEditor({ mode: 'create' })}
                >
                  <Plus className="h-4 w-4" />
                  新增 Server
                </button>
              )}
            </div>
          ) : (
            filteredServers.map((server) => {
              const isSelected = selected?.id === server.id
              return (
                <div
                  key={server.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedId(server.id)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') setSelectedId(server.id)
                  }}
                  className={`group relative flex min-h-[72px] cursor-pointer items-center justify-between rounded-lg px-3 py-2.5 transition-all outline-none ${
                    isSelected
                      ? 'bg-accent text-accent-foreground shadow-xs'
                      : 'hover:bg-secondary/70 text-foreground'
                  }`}
                >
                  <div className="min-w-0 flex-1 pr-2">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-[13px] font-semibold">{server.id}</span>
                      {!server.enabled && (
                        <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-muted-foreground">
                          已禁用
                        </span>
                      )}
                      {server.oauth?.status === 'authorization_required' && (
                        <span className="shrink-0 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-700 dark:text-amber-300">
                          需授权
                        </span>
                      )}
                      {server.oauth?.status === 'authorizing' && (
                        <span className="shrink-0 rounded bg-blue-500/15 px-1.5 py-0.5 text-[10px] text-blue-700 dark:text-blue-300">
                          授权中
                        </span>
                      )}
                      {server.oauth?.status === 'authorized' && (
                        <span className="shrink-0 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-700 dark:text-emerald-300">
                          OAuth
                        </span>
                      )}
                    </div>
                    <p className="mt-1 truncate text-[11px] text-muted-foreground">
                      {server.transport.type} · {server.enabled ? '已启用' : '已禁用'} ·{' '}
                      {server.connectionStatus === 'connected' ? '已连接' : '未连接'}
                    </p>
                  </div>

                  <div className="flex shrink-0 items-center gap-0.5 opacity-90 transition group-hover:opacity-100">
                    <IconButton
                      aria-label={`编辑${server.id}`}
                      tooltip="编辑配置"
                      size="icon-sm"
                      onClick={(event) => {
                        event.stopPropagation()
                        setServerEditor({ mode: 'edit', server })
                      }}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                    </IconButton>
                    <IconButton
                      aria-label={`删除${server.id}`}
                      tooltip="删除 Server"
                      size="icon-sm"
                      className="text-destructive hover:text-destructive"
                      onClick={(event) => {
                        event.stopPropagation()
                        void remove(server)
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </IconButton>
                  </div>
                </div>
              )
            })
          )}
        </div>
      </div>

      {/* 右侧主区域：选中的 Server 详情与工具管理 */}
      <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {selected ? (
          <>
            {/* 顶栏：标题与快捷操作栏 */}
            <div className="flex h-[48px] shrink-0 items-center justify-between border-b border-border px-6">
              <div className="min-w-0 flex items-center gap-3">
                <h2 className="truncate text-[14px] font-semibold text-foreground">
                  {selected.id}
                </h2>
                <span className="rounded bg-secondary px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                  {selected.transport.type}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {selected.oauth?.supported && (
                  <Button
                    variant="outline"
                    size="sm"
                    className={`h-8 gap-1.5 text-xs ${
                      selected.oauth.status === 'authorization_required'
                        ? 'border-amber-500/50 text-amber-700 hover:bg-amber-500/10 dark:text-amber-300'
                        : 'text-foreground hover:text-primary'
                    }`}
                    onClick={() => void startOAuth(selected)}
                    disabled={busy}
                  >
                    <KeyRound className="h-3.5 w-3.5" />
                    {selected.oauth.status === 'authorized' ? '重新授权' : 'OAuth 授权'}
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs text-foreground hover:text-primary"
                  onClick={() => setServerEditor({ mode: 'edit', server: selected })}
                  disabled={busy}
                >
                  <Pencil className="h-3.5 w-3.5" />
                  编辑配置
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs text-foreground hover:text-primary"
                  onClick={testConnection}
                  disabled={busy}
                >
                  <TestTube2 className="h-3.5 w-3.5" />
                  测试连接
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs text-foreground hover:text-primary"
                  onClick={discover}
                  disabled={busy}
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} />
                  刷新 Tool
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 gap-1.5 text-xs text-foreground"
                  onClick={toggle}
                  disabled={busy}
                >
                  <Power className="h-3.5 w-3.5" />
                  {selected.enabled ? '禁用' : '启用'}
                </Button>
              </div>
            </div>

            {/* 滚动详情内容区 */}
            <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5 space-y-6">
              {/* 1. 基本状态指标 */}
              <div className="rounded-lg border border-border bg-card p-4 space-y-2">
                <h3 className="text-[13px] font-semibold text-foreground">运行状态</h3>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-[12px]">
                  <div>
                    <span className="text-muted-foreground">Catalog 状态：</span>
                    <span className="font-medium ml-1">
                      {formatCatalogStatus(selected.catalogStatus)}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">连接状态：</span>
                    <span className="font-medium ml-1">
                      {formatConnectionStatus(selected.connectionStatus)}
                    </span>
                  </div>
                  <div>
                    <span className="text-muted-foreground">凭据状态：</span>
                    <span className="font-medium text-foreground ml-1">
                      {selected.hasCredentials ? '已配置' : '未配置'}
                    </span>
                  </div>
                  {selected.transport.type === 'streamable-http' && (
                    <div>
                      <span className="text-muted-foreground">OAuth 状态：</span>
                      <span className="font-medium ml-1">
                        {formatOAuthStatus(selected.oauth)}
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* 1.5 OAuth 2.1 授权状态卡片 */}
              {selected.oauth?.supported &&
                (selected.oauth.configured ||
                  selected.oauth.hasTokens ||
                  publicOAuthRedirectUrl ||
                  selected.oauth.status === 'authorization_required' ||
                  selected.oauth.status === 'authorizing') && (
                <div className="rounded-lg border border-border bg-card p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                    <div>
                      <h3 className="text-[13px] font-semibold text-foreground">OAuth 2.1 授权</h3>
                      <p className="text-[11px] text-muted-foreground">
                        {publicOAuthRedirectUrl
                          ? '使用 Gateway 的 HTTPS 对外地址自动回调，也可手动粘贴。'
                          : '使用本机回环回调；无法自动回调时可手动粘贴回调 URL。'}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Button
                        variant={selected.oauth.status === 'authorization_required' ? 'default' : 'outline'}
                        size="sm"
                        className="h-7 gap-1.5 text-[11px]"
                        onClick={() => void startOAuth(selected)}
                        disabled={busy}
                      >
                        <KeyRound className="h-3 w-3" />
                        {selected.oauth.status === 'authorized' ? '重新授权' : 'OAuth 登录授权'}
                      </Button>
                      {(selected.oauth.hasTokens || selected.oauth.status === 'authorized') && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="h-7 gap-1 text-[11px] text-destructive hover:text-destructive"
                          onClick={disconnectOAuth}
                          disabled={busy}
                        >
                          <LogOut className="h-3 w-3" />
                          断开授权
                        </Button>
                      )}
                    </div>
                  </div>

                  {publicOAuthRedirectUrl && (
                    <div className="space-y-1 text-[11px] text-muted-foreground">
                      <div className="flex flex-wrap items-center gap-2">
                        <span>登记到授权提供方的回调 URI</span>
                        <Button type="button" variant="outline" size="sm" className="h-7 gap-1.5 text-[11px]"
                          onClick={() => { void copyOAuthRedirectUrl(publicOAuthRedirectUrl) }}>
                          <Copy className="h-3 w-3" aria-hidden="true" />
                          复制回调 URI
                        </Button>
                      </div>
                      <code className="break-all font-mono text-foreground">{publicOAuthRedirectUrl}</code>
                    </div>
                  )}

                  {selected.oauth.lastError && (
                    <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[12px] text-amber-900 dark:text-amber-200">
                      <div className="flex items-center gap-2 min-w-0">
                        <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                        <span className="break-words">{selected.oauth.lastError}</span>
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 shrink-0 text-xs border-amber-500/40 bg-background hover:bg-amber-500/20"
                        onClick={() => void startOAuth(selected)}
                        disabled={busy}
                      >
                        立即授权
                      </Button>
                    </div>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-[12px]">
                    <div>
                      <span className="text-muted-foreground">授权状态：</span>
                      <span className="font-medium ml-1">{formatOAuthStatus(selected.oauth)}</span>
                    </div>
                    <div>
                      <span className="text-muted-foreground">后台自动刷新：</span>
                      <span className="font-medium ml-1 text-foreground">
                        {selected.oauth.hasRefreshToken ? '支持（已持有 Refresh Token）' : '否'}
                      </span>
                    </div>
                    {selected.oauth.expiresAt && (
                      <div>
                        <span className="text-muted-foreground">令牌过期时间：</span>
                        <span className="font-mono text-[11px] ml-1 text-foreground">
                          {new Date(selected.oauth.expiresAt).toLocaleString()}
                        </span>
                      </div>
                    )}
                    {selected.oauth.hasClientSecret && (
                      <div>
                        <span className="text-muted-foreground">Client Secret：</span>
                        <span className="font-medium ml-1 text-emerald-600 dark:text-emerald-400">已安全保存</span>
                      </div>
                    )}
                    {selected.oauth.issuer && (
                      <div className="md:col-span-2 break-all">
                        <span className="text-muted-foreground">Issuer：</span>
                        <code className="font-mono text-[11px] ml-1 text-foreground">{selected.oauth.issuer}</code>
                      </div>
                    )}
                    {selected.oauth.scope && (
                      <div className="md:col-span-2 break-all">
                        <span className="text-muted-foreground">已授予 Scope：</span>
                        <code className="font-mono text-[11px] ml-1 text-foreground">{selected.oauth.scope}</code>
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* 2. 传输连接配置概览 */}
              <div className="rounded-lg border border-border bg-card p-4 space-y-3">
                <div className="flex items-center justify-between border-b border-border pb-3">
                  <div>
                    <h3 className="text-[13px] font-semibold text-foreground">连接传输设置</h3>
                    <p className="text-[11px] text-muted-foreground">
                      {selected.transport.type === 'stdio'
                        ? '本机子进程 (stdio)'
                        : '远程 HTTP 服务 (Streamable HTTP)'}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 gap-1 text-[11px]"
                      onClick={() => setServerEditor({ mode: 'edit', server: selected })}
                      disabled={busy}
                    >
                      <Pencil className="h-3 w-3" />
                      编辑配置
                    </Button>
                    {selected.hasCredentials && (
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 gap-1 text-[11px] text-destructive hover:text-destructive"
                        onClick={clearCredentials}
                        disabled={busy}
                      >
                        <Trash2 className="h-3 w-3" />
                        清除凭据
                      </Button>
                    )}
                  </div>
                </div>

                <div className="space-y-3 text-[12px]">
                  <div>
                    <span className="text-[11px] font-medium text-muted-foreground block mb-1">
                      {selected.transport.type === 'stdio' ? '可执行命令 (Command)' : 'Streamable HTTP URL'}
                    </span>
                    <div className="flex items-center gap-2 rounded-md border border-border bg-secondary/40 px-3 py-1.5 font-mono text-[12px] text-foreground break-all">
                      {selected.transport.type === 'stdio' ? (
                        <Terminal className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      ) : (
                        <Globe className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      )}
                      <span>{selected.transport.type === 'stdio' ? selected.transport.command : selected.transport.url}</span>
                    </div>
                  </div>

                  {selected.transport.type === 'stdio' && selected.transport.args.length > 0 && (
                    <div>
                      <span className="text-[11px] font-medium text-muted-foreground block mb-1">
                        启动参数 (Args)
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {selected.transport.args.map((arg, idx) => (
                          <span
                            key={idx}
                            className="rounded bg-secondary px-2 py-0.5 font-mono text-[11px] text-foreground"
                          >
                            {arg}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}

                  <div className="pt-2 border-t border-border/60">
                    <span className="text-[11px] font-medium text-muted-foreground block mb-1.5">
                      {selected.transport.type === 'stdio' ? '环境变量 (Environment Variables)' : '请求头与密钥 (Headers)'}
                    </span>
                    {selectedCredentialKeys.length === 0 ? (
                      <p className="text-[11px] text-muted-foreground">未配置环境变量或 Header</p>
                    ) : (
                      <div className="flex flex-wrap gap-2">
                        {selectedCredentialKeys.map((key) => (
                          <div
                            key={key}
                            className="flex items-center gap-1.5 rounded-md border border-border bg-secondary/30 px-2.5 py-1 text-[11px]"
                          >
                            <span className="font-mono font-medium text-foreground">{key}</span>
                            {selected.hasCredentials && (
                              <span className="flex items-center gap-0.5 text-[10px] text-emerald-600 dark:text-emerald-400">
                                <ShieldCheck className="h-3 w-3" />
                                已配置
                              </span>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              {/* 3. Tool Catalog */}
              <div className="rounded-lg border border-border bg-card p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
                  <div>
                    <h3 className="text-[13px] font-semibold text-foreground">
                      Tool 目录
                    </h3>
                    <p className="text-[11px] text-muted-foreground">
                      Agent 可按需搜索并激活已启用 Server 的 Tool
                    </p>
                  </div>
                </div>

                {selected.catalogStatus !== 'fresh' && (
                  <div className="flex items-center justify-between gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[12px] text-amber-900 dark:text-amber-200">
                    <div className="flex items-center gap-2">
                      <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                      <span>
                        {selected.catalogStatus === 'missing'
                          ? '当前服务尚未探测 Tool 目录。点击「启用」或右侧「立即探测」即可自动探测并加载工具。'
                          : '服务配置已发生变更，需重新探测 Tool 目录以确保工具清单最新。'}
                      </span>
                    </div>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-7 shrink-0 text-xs border-amber-500/40 bg-background hover:bg-amber-500/20"
                      onClick={discover}
                      disabled={busy}
                    >
                      <RefreshCw className={`h-3 w-3 mr-1 ${busy ? 'animate-spin' : ''}`} />
                      立即探测 Tool
                    </Button>
                  </div>
                )}

                <div className="divide-y divide-border">
                  {tools.length === 0 ? (
                    <div className="py-8 text-center text-[12px] text-muted-foreground">
                      尚未探测到 Tool，请点击右上角「刷新 Tool」
                    </div>
                  ) : (
                    tools.map((tool) => (
                      <div key={tool.name} className="py-3 first:pt-0 space-y-1.5">
                        <div className="flex items-center justify-between gap-3">
                          <span className="font-semibold text-[13px] text-foreground break-all">
                            {tool.title ?? tool.name}
                          </span>
                        </div>
                        <p className="text-[11px] text-muted-foreground">
                          {tool.description || '无详细描述'}
                        </p>
                      </div>
                    ))
                  )}

                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center text-[13px] text-muted-foreground">
            <Server className="mb-2 h-8 w-8 stroke-[1.5]" />
            <span>请在左侧选择或新增 MCP 服务</span>
          </div>
        )}
      </section>

      {/* 统一 MCP Server 新增/编辑模态弹窗 */}
      <McpDialog
        editor={serverEditor}
        onOpenChange={(open) => !open && setServerEditor(null)}
        onSaved={handleServerSaved}
      />

      {/* OAuth 2.1 授权交互弹窗（自动回调与手动粘贴共用会话） */}
      <McpOAuthDialog
        server={oauthSession?.server ?? null}
        flow={oauthSession?.flow ?? null}
        onClose={() => setOauthSession(null)}
        onCompleted={handleOAuthCompleted}
        onRetry={(target) => {
          setOauthSession(null)
          void startOAuth(target)
        }}
        onServerUpdated={handleServerSaved}
      />
    </div>
  )
}

type OAuthDiscoveryMode = 'auto' | 'metadata' | 'manual'

/** MCP Server 新增与编辑弹窗组件 */
function McpDialog({
  editor,
  onOpenChange,
  onSaved,
}: {
  editor: McpServerEditor | null
  onOpenChange: (open: boolean) => void
  onSaved: (server: McpServerView) => void
}) {
  const editing = editor?.mode === 'edit' ? editor.server : null
  const [type, setType] = useState<TransportType>('streamable-http')
  const [protocol, setProtocol] = useState<McpProtocolMode>('auto')
  const [id, setId] = useState('')
  const [endpoint, setEndpoint] = useState('https://')
  const [args, setArgs] = useState('')
  const [variables, setVariables] = useState<McpVariableItem[]>([])
  const [oauthEnabled, setOAuthEnabled] = useState(false)
  const [oauthAdvancedOpen, setOAuthAdvancedOpen] = useState(false)
  const [oauthClientId, setOAuthClientId] = useState('')
  const [oauthClientSecret, setOAuthClientSecret] = useState('')
  const [oauthHasExistingSecret, setOAuthHasExistingSecret] = useState(false)
  const [oauthClearSecret, setOAuthClearSecret] = useState(false)
  const [showOAuthSecret, setShowOAuthSecret] = useState(false)
  const [oauthScope, setOAuthScope] = useState('')
  const [oauthCallbackUrl, setOAuthCallbackUrl] = useState('')
  const [oauthCallbackPort, setOAuthCallbackPort] = useState('')
  const [oauthClientName, setOAuthClientName] = useState('')
  const [oauthDiscoveryMode, setOAuthDiscoveryMode] = useState<OAuthDiscoveryMode>('auto')
  const [oauthMetadataUrl, setOAuthMetadataUrl] = useState('')
  const [oauthAuthEndpoint, setOAuthAuthEndpoint] = useState('')
  const [oauthTokenEndpoint, setOAuthTokenEndpoint] = useState('')
  const [oauthIssuer, setOAuthIssuer] = useState('')
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!editor) return
    if (editor.mode === 'create') {
      setType('streamable-http')
      setProtocol('auto')
      setId('')
      setEndpoint('https://')
      setArgs('')
      setVariables([])
      setOAuthEnabled(false)
      setOAuthAdvancedOpen(false)
      setOAuthClientId('')
      setOAuthClientSecret('')
      setOAuthHasExistingSecret(false)
      setOAuthClearSecret(false)
      setShowOAuthSecret(false)
      setOAuthScope('')
      setOAuthCallbackUrl('')
      setOAuthCallbackPort('')
      setOAuthClientName('')
      setOAuthDiscoveryMode('auto')
      setOAuthMetadataUrl('')
      setOAuthAuthEndpoint('')
      setOAuthTokenEndpoint('')
      setOAuthIssuer('')
    } else {
      const server = editor.server
      setType(server.transport.type)
      setProtocol(server.transport.protocol ?? 'auto')
      setId(server.id)
      setEndpoint(server.transport.type === 'stdio' ? server.transport.command : server.transport.url)
      setArgs(server.transport.type === 'stdio' ? server.transport.args.join('\n') : '')
      const keys =
        server.transport.type === 'stdio'
          ? server.transport.environmentKeys
          : server.transport.headerKeys
      setVariables(
        keys.map((k) => ({
          id: createUuid(),
          key: k,
          value: '',
          isExisting: server.hasCredentials,
          showPlaintext: false,
        })),
      )
      const oauth = server.transport.type === 'streamable-http' ? server.transport.oauth : undefined
      const hasOAuth = oauth !== undefined
      setOAuthEnabled(hasOAuth)
      setOAuthClientId(oauth?.clientId ?? '')
      setOAuthClientSecret('')
      setOAuthHasExistingSecret(Boolean(server.oauth?.hasClientSecret))
      setOAuthClearSecret(false)
      setShowOAuthSecret(false)
      setOAuthScope(oauth?.scope ?? '')
      setOAuthCallbackUrl(oauth?.callbackUrl ?? '')
      setOAuthCallbackPort(oauth?.callbackPort !== undefined ? String(oauth.callbackPort) : '')
      setOAuthClientName(oauth?.clientName ?? '')
      const mode: OAuthDiscoveryMode = oauth?.authorizationEndpoint && oauth?.tokenEndpoint
        ? 'manual'
        : oauth?.authServerMetadataUrl
          ? 'metadata'
          : 'auto'
      setOAuthDiscoveryMode(mode)
      setOAuthMetadataUrl(oauth?.authServerMetadataUrl ?? '')
      setOAuthAuthEndpoint(oauth?.authorizationEndpoint ?? '')
      setOAuthTokenEndpoint(oauth?.tokenEndpoint ?? '')
      setOAuthIssuer(oauth?.issuer ?? '')
      setOAuthAdvancedOpen(Boolean(
        oauth?.clientId ||
        server.oauth?.hasClientSecret ||
        oauth?.scope ||
        oauth?.callbackUrl ||
        oauth?.callbackPort !== undefined ||
        oauth?.clientName ||
        mode !== 'auto',
      ))
    }
  }, [editor])

  const addVariable = () => {
    setVariables((list) => [
      ...list,
      { id: createUuid(), key: '', value: '', isExisting: false, showPlaintext: false },
    ])
  }

  const removeVariable = (varId: string) => {
    setVariables((list) => list.filter((item) => item.id !== varId))
  }

  const updateVariable = (varId: string, field: 'key' | 'value', val: string) => {
    setVariables((list) =>
      list.map((item) => (item.id === varId ? { ...item, [field]: val } : item)),
    )
  }

  const toggleVariableVisibility = (varId: string) => {
    setVariables((list) =>
      list.map((item) =>
        item.id === varId ? { ...item, showPlaintext: !item.showPlaintext } : item,
      ),
    )
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (saving) return

    const cleanId = id.trim()
    const cleanEndpoint = endpoint.trim()
    if (!cleanId || !cleanEndpoint) return

    const validVars = variables
      .map((item) => ({
        key: item.key.trim(),
        value: item.value.trim(),
        isExisting: item.isExisting,
      }))
      .filter((item) => item.key.length > 0 || item.value.length > 0)

    const keyPattern =
      type === 'stdio'
        ? /^[A-Za-z_][A-Za-z0-9_]*$/
        : /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/

    for (const v of validVars) {
      if (!v.key) {
        toast.error('存在未填写名称的变量项')
        return
      }
      if (!keyPattern.test(v.key)) {
        toast.error(
          type === 'stdio'
            ? `环境变量名「${v.key}」不合法，只允许字母、数字和下划线，且不能以数字开头`
            : `Header 名「${v.key}」不合法`,
        )
        return
      }
      if (!v.isExisting && !v.value) {
        toast.error(`请为新变量「${v.key}」输入变量值`)
        return
      }
      if (v.isExisting && editing && !editing.hasCredentials && !v.value) {
        toast.error(`变量「${v.key}」尚未设置凭据值，请输入`)
        return
      }
    }

    const normalizedKeys =
      type === 'stdio'
        ? validVars.map((v) => v.key)
        : validVars.map((v) => v.key.toLowerCase())
    if (new Set(normalizedKeys).size !== validVars.length) {
      toast.error('存在重复的变量名，请检查')
      return
    }

    let oauthConfig: McpOAuthTransportConfig | undefined
    const cleanOAuthSecret = oauthClientSecret.trim()
    if (type === 'streamable-http' && oauthEnabled) {
      if (normalizedKeys.includes('authorization')) {
        toast.error('开启 OAuth 认证时，不能同时配置静态 Authorization Header')
        return
      }
      const nextOAuth: McpOAuthTransportConfig = {}
      const cleanClientId = oauthClientId.trim()
      if (cleanClientId) nextOAuth.clientId = cleanClientId
      if (cleanOAuthSecret && !cleanClientId) {
        toast.error('填写 Client Secret 前必须先填写预注册 Client ID')
        return
      }
      const cleanScope = oauthScope.trim()
      if (cleanScope) nextOAuth.scope = cleanScope
      const cleanCallbackUrl = oauthCallbackUrl.trim()
      if (cleanCallbackUrl) nextOAuth.callbackUrl = cleanCallbackUrl
      const cleanCallbackPort = oauthCallbackPort.trim()
      if (cleanCallbackPort) {
        const parsedPort = Number(cleanCallbackPort)
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
          toast.error('回调端口必须是 1 到 65535 之间的整数')
          return
        }
        nextOAuth.callbackPort = parsedPort
      }
      const cleanClientName = oauthClientName.trim()
      if (cleanClientName) nextOAuth.clientName = cleanClientName
      if (oauthDiscoveryMode === 'metadata') {
        const cleanMetadata = oauthMetadataUrl.trim()
        if (!cleanMetadata) {
          toast.error('请选择自动发现或填写授权服务器元数据 URL')
          return
        }
        nextOAuth.authServerMetadataUrl = cleanMetadata
      } else if (oauthDiscoveryMode === 'manual') {
        const cleanAuthEp = oauthAuthEndpoint.trim()
        const cleanTokenEp = oauthTokenEndpoint.trim()
        if (!cleanClientId) {
          toast.error('手动填写 OAuth 端点模式需要同时填写预注册 Client ID')
          return
        }
        if (!cleanAuthEp || !cleanTokenEp) {
          toast.error('手动端点模式需要同时填写授权端点（Authorization Endpoint）与令牌端点（Token Endpoint）')
          return
        }
        nextOAuth.authorizationEndpoint = cleanAuthEp
        nextOAuth.tokenEndpoint = cleanTokenEp
        const cleanIssuer = oauthIssuer.trim()
        if (cleanIssuer) nextOAuth.issuer = cleanIssuer
      }
      oauthConfig = nextOAuth
    }

    setSaving(true)
    try {
      const keys = validVars.map((v) => v.key)
      const protocolOption = protocol === '2026-07-28' ? { protocol } : {}
      const newTransport: McpTransportConfig =
        type === 'stdio'
          ? {
              type: 'stdio',
              command: cleanEndpoint,
              args: splitLines(args),
              environmentKeys: keys,
              ...protocolOption,
            }
          : {
              type: 'streamable-http',
              url: cleanEndpoint,
              headerKeys: keys,
              ...protocolOption,
              ...(oauthConfig !== undefined ? { oauth: oauthConfig } : {}),
            }

      if (!editing) {
        let server = await createMcpServer({
          id: cleanId,
          name: cleanId,
          transport: newTransport,
        })

        const credentials: Record<string, string> = {}
        for (const v of validVars) {
          if (v.value) credentials[v.key] = v.value
        }
        const secretPayload: Omit<UpdateMcpServerInput, 'expectedVersion'> = {}
        if (keys.length > 0 && Object.keys(credentials).length > 0) {
          secretPayload.credentials = credentials
        }
        if (oauthConfig?.clientId && cleanOAuthSecret) {
          secretPayload.oauthClientSecret = cleanOAuthSecret
        }
        if (Object.keys(secretPayload).length > 0) {
          server = await updateMcpServer(server.id, {
            expectedVersion: server.version,
            ...secretPayload,
          })
        }

        onSaved(server)
        onOpenChange(false)
        toast.success(`MCP 服务「${server.id}」已添加`)
      } else {
        let currentServer = editing
        const transportChanged =
          JSON.stringify(newTransport) !== JSON.stringify(editing.transport)

        if (transportChanged) {
          currentServer = await updateMcpServer(editing.id, {
            expectedVersion: currentServer.version,
            transport: newTransport,
          })
        }

        const credentialUpdates: Record<string, string> = {}
        for (const v of validVars) {
          if (v.value) {
            credentialUpdates[v.key] = v.value
          }
        }
        const secretPayload: Omit<UpdateMcpServerInput, 'expectedVersion'> = {}
        if (keys.length === 0 && editing.hasCredentials) {
          secretPayload.credentials = null
        } else if (Object.keys(credentialUpdates).length > 0) {
          secretPayload.credentials = credentialUpdates
        }
        if (oauthConfig?.clientId) {
          if (cleanOAuthSecret) {
            secretPayload.oauthClientSecret = cleanOAuthSecret
          } else if (oauthClearSecret && oauthHasExistingSecret) {
            secretPayload.oauthClientSecret = null
          }
        }
        if (Object.keys(secretPayload).length > 0) {
          currentServer = await updateMcpServer(editing.id, {
            expectedVersion: currentServer.version,
            ...secretPayload,
          })
        }

        onSaved(currentServer)
        onOpenChange(false)
        toast.success(`MCP 服务「${currentServer.id}」配置已更新`)
      }
    } catch (error) {
      if (isVersionConflictError(error)) {
        notifyVersionConflict({
          resourceLabel: 'MCP 服务配置',
          onRefresh: () => {
            onOpenChange(false)
            window.dispatchEvent(new Event('focus'))
          },
        })
      } else {
        toast.error(`保存失败: ${(error as Error).message}`)
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={Boolean(editor)} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100vh-32px)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{editing ? `编辑 MCP 服务 (${editing.id})` : '新增 MCP 服务'}</DialogTitle>
          <DialogDescription>
            {editing
              ? '修改 MCP 服务的连接传输参数及环境变量/Header 密钥'
              : '配置 Model Context Protocol 扩展工具服务'}
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-4">
          <div className="grid grid-cols-2 gap-1 rounded-md border border-input p-1">
            <Button
              type="button"
              size="sm"
              variant={type === 'streamable-http' ? 'secondary' : 'ghost'}
              onClick={() => {
                setType('streamable-http')
                if (!editing) setEndpoint('https://')
              }}
            >
              Streamable HTTP
            </Button>
            <Button
              type="button"
              size="sm"
              variant={type === 'stdio' ? 'secondary' : 'ghost'}
              onClick={() => {
                setType('stdio')
                if (!editing) setEndpoint('')
              }}
            >
              stdio 本机进程
            </Button>
          </div>

          <div>
            <label className="text-[12px] font-medium text-foreground mb-1 block">
              Server 唯一标识 (ID)
            </label>
            <Input
              placeholder="例如: github-tools"
              value={id}
              onChange={(e) => setId(e.target.value)}
              disabled={Boolean(editing)}
              required
            />
            {editing && (
              <p className="mt-1 text-[10px] text-muted-foreground">服务标识创建后不可更改</p>
            )}
          </div>

          <div>
            <label className="text-[12px] font-medium text-foreground mb-1 block">
              {type === 'stdio' ? '可执行命令 (Command)' : 'Streamable HTTP URL'}
            </label>
            <Input
              placeholder={type === 'stdio' ? '例如: npx' : 'https://mcp.example.com/sse'}
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              required
            />
            {type === 'stdio' && (
              <p className="mt-1 text-[10px] text-muted-foreground">
                请仅填写可执行文件名或完整路径，参数拆到下方「运行参数」中填写（不要把参数拼在命令里）。
              </p>
            )}
          </div>

          {type === 'stdio' && (
            <div>
              <label className="text-[12px] font-medium text-foreground mb-1 block">
                运行参数（每行一个）
              </label>
              <textarea
                className="min-h-16 w-full rounded-md border border-input bg-card p-2 text-[12px] font-mono outline-none focus:ring-2 focus:ring-ring"
                placeholder="-y&#10;@modelcontextprotocol/server-github"
                value={args}
                onChange={(e) => setArgs(e.target.value)}
              />
            </div>
          )}

          <div>
            <label className="text-[12px] font-medium text-foreground mb-1 block">
              协议版本 (Protocol)
            </label>
            <select
              aria-label="MCP 协议版本"
              value={protocol}
              onChange={(e) => setProtocol(e.target.value as McpProtocolMode)}
              className="h-9 w-full rounded-md border border-input bg-background px-2.5 text-[12px] outline-none focus:ring-2 focus:ring-ring"
            >
              <option value="auto">自动协商（默认）</option>
              <option value="2026-07-28">MCP 2026-07-28（无状态）</option>
            </select>
            <p className="mt-1 text-[10px] text-muted-foreground">
              默认先执行 initialize 并在被拒时自动回退无状态协议；对同时支持两版的 Server 可显式固定 2026-07-28。
            </p>
          </div>

          {type === 'streamable-http' && (
            <div className="rounded-lg border border-border bg-secondary/20 p-3 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <label htmlFor="mcp-oauth-enabled" className="text-[12px] font-medium text-foreground block">
                    启用 OAuth 2.1 认证
                  </label>
                  <p className="mt-0.5 text-[10px] text-muted-foreground">
                    支持 RFC 9728 / 8414 自动发现与动态客户端注册（DCR），多数远程服务直接勾选保存后即可授权；不可与静态 Authorization Header 同时使用。
                  </p>
                </div>
                <input
                  id="mcp-oauth-enabled"
                  type="checkbox"
                  checked={oauthEnabled}
                  onChange={(event) => setOAuthEnabled(event.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded border-input accent-primary"
                />
              </div>

              {oauthEnabled && (
                <div className="border-t border-border/60 pt-2.5 space-y-3">
                  <button
                    type="button"
                    onClick={() => setOAuthAdvancedOpen((open) => !open)}
                    className="flex items-center gap-1 text-[11px] font-medium text-muted-foreground hover:text-foreground"
                  >
                    {oauthAdvancedOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
                    <span>高级 OAuth 配置（预注册客户端 / 自定义端点，可选）</span>
                  </button>

                  {oauthAdvancedOpen && (
                    <div className="space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="text-[11px] font-medium text-foreground mb-1 block">
                            Client ID（可选）
                          </label>
                          <Input
                            placeholder="留空则使用 DCR 动态注册"
                            value={oauthClientId}
                            onChange={(e) => setOAuthClientId(e.target.value)}
                            className="h-8 font-mono text-[12px]"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] font-medium text-foreground mb-1 block">
                            Client Secret（可选，需先填 Client ID）
                          </label>
                          <div className="relative">
                            <Input
                              type={showOAuthSecret ? 'text' : 'password'}
                              autoComplete="off"
                              disabled={!oauthClientId.trim() || oauthClearSecret}
                              placeholder={
                                oauthClearSecret
                                  ? '保存时将清除已保存的 Client Secret'
                                  : oauthHasExistingSecret
                                    ? '已安全保存（留空保持不变）'
                                    : '公开客户端可留空'
                              }
                              value={oauthClientSecret}
                              onChange={(e) => setOAuthClientSecret(e.target.value)}
                              className="h-8 pr-8 font-mono text-[12px]"
                            />
                            <button
                              type="button"
                              onClick={() => setShowOAuthSecret((v) => !v)}
                              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                              tabIndex={-1}
                              title={showOAuthSecret ? '隐藏明文' : '显示明文'}
                            >
                              {showOAuthSecret ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                            </button>
                          </div>
                          {oauthHasExistingSecret && oauthClientId.trim() && (
                            <label className="mt-1 flex items-center gap-1.5 text-[10px] text-muted-foreground">
                              <input
                                type="checkbox"
                                checked={oauthClearSecret}
                                onChange={(e) => {
                                  setOAuthClearSecret(e.target.checked)
                                  if (e.target.checked) setOAuthClientSecret('')
                                }}
                                className="h-3 w-3 accent-destructive"
                              />
                              清除已保存的 Client Secret
                            </label>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="text-[11px] font-medium text-foreground mb-1 block">
                            Scope（空格分隔，可选）
                          </label>
                          <Input
                            placeholder="如 read write offline_access"
                            value={oauthScope}
                            onChange={(e) => setOAuthScope(e.target.value)}
                            className="h-8 font-mono text-[12px]"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] font-medium text-foreground mb-1 block">
                            客户端名称（DCR 可选）
                          </label>
                          <Input
                            placeholder="默认 Keiko"
                            value={oauthClientName}
                            onChange={(e) => setOAuthClientName(e.target.value)}
                            className="h-8 text-[12px]"
                          />
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                        <div>
                          <label className="text-[11px] font-medium text-foreground mb-1 block">
                            回调 URI（仅限本机回环，可选）
                          </label>
                          <Input
                            placeholder="http://127.0.0.1:8080/callback"
                            value={oauthCallbackUrl}
                            onChange={(e) => setOAuthCallbackUrl(e.target.value)}
                            className="h-8 font-mono text-[12px]"
                          />
                        </div>
                        <div>
                          <label className="text-[11px] font-medium text-foreground mb-1 block">
                            固定回调端口（1–65535，可选）
                          </label>
                          <Input
                            type="number"
                            min={1}
                            max={65535}
                            placeholder="留空自动分配"
                            value={oauthCallbackPort}
                            onChange={(e) => setOAuthCallbackPort(e.target.value)}
                            className="h-8 font-mono text-[12px]"
                          />
                        </div>
                      </div>

                      <div>
                        <label className="text-[11px] font-medium text-foreground mb-1 block">
                          授权端点发现方式
                        </label>
                        <select
                          aria-label="OAuth 授权端点发现方式"
                          value={oauthDiscoveryMode}
                          onChange={(e) => setOAuthDiscoveryMode(e.target.value as OAuthDiscoveryMode)}
                          className="h-8 w-full rounded-md border border-input bg-background px-2 text-[12px] outline-none focus:ring-2 focus:ring-ring"
                        >
                          <option value="auto">自动发现（默认，RFC 9728 / RFC 8414）</option>
                          <option value="metadata">自定义元数据 URL（authServerMetadataUrl）</option>
                          <option value="manual">手动填写端点（无 .well-known 自动发现）</option>
                        </select>
                      </div>

                      {oauthDiscoveryMode === 'metadata' && (
                        <div>
                          <label className="text-[11px] font-medium text-foreground mb-1 block">
                            授权服务器元数据 URL
                          </label>
                          <Input
                            placeholder="https://auth.example.com/.well-known/oauth-authorization-server"
                            value={oauthMetadataUrl}
                            onChange={(e) => setOAuthMetadataUrl(e.target.value)}
                            className="h-8 font-mono text-[12px]"
                          />
                        </div>
                      )}

                      {oauthDiscoveryMode === 'manual' && (
                        <div className="space-y-2.5 rounded-md border border-border/70 bg-background/60 p-2.5">
                          <div>
                            <label className="text-[11px] font-medium text-foreground mb-1 block">
                              授权端点 (Authorization Endpoint)
                            </label>
                            <Input
                              placeholder="https://github.com/login/oauth/authorize"
                              value={oauthAuthEndpoint}
                              onChange={(e) => setOAuthAuthEndpoint(e.target.value)}
                              className="h-8 font-mono text-[12px]"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] font-medium text-foreground mb-1 block">
                              令牌端点 (Token Endpoint)
                            </label>
                            <Input
                              placeholder="https://github.com/login/oauth/access_token"
                              value={oauthTokenEndpoint}
                              onChange={(e) => setOAuthTokenEndpoint(e.target.value)}
                              className="h-8 font-mono text-[12px]"
                            />
                          </div>
                          <div>
                            <label className="text-[11px] font-medium text-foreground mb-1 block">
                              Issuer（可选，用于 RFC 9207 iss 校验）
                            </label>
                            <Input
                              placeholder="默认取授权端点 origin"
                              value={oauthIssuer}
                              onChange={(e) => setOAuthIssuer(e.target.value)}
                              className="h-8 font-mono text-[12px]"
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <div>
                <label className="text-[12px] font-medium text-foreground block">
                  {type === 'stdio' ? '环境变量 (Environment Variables)' : '请求头与密钥 (Headers)'}
                </label>
                <p className="text-[10px] text-muted-foreground">
                  可选配置：服务运行所需的环境变量或请求头及对应值
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 gap-1 text-[11px]"
                onClick={addVariable}
              >
                <Plus className="h-3 w-3" />
                {type === 'stdio' ? '添加变量' : '添加 Header'}
              </Button>
            </div>

            {variables.length === 0 ? (
              <div className="rounded-md border border-dashed border-border py-3 text-center text-[12px] text-muted-foreground">
                暂未配置{type === 'stdio' ? '环境变量' : '请求头'}（可选）
              </div>
            ) : (
              <div className="space-y-2">
                <div className="grid grid-cols-[1fr_1fr_32px] gap-2 px-1 text-[10px] font-medium text-muted-foreground">
                  <span>{type === 'stdio' ? '变量名' : 'Header 名称'}</span>
                  <span>{type === 'stdio' ? '变量值 / 凭据' : 'Header 密钥值'}</span>
                  <span />
                </div>
                {variables.map((item) => (
                  <div key={item.id} className="grid grid-cols-[1fr_1fr_32px] items-center gap-2">
                    <Input
                      placeholder={type === 'stdio' ? '如 GITHUB_TOKEN' : '如 Authorization'}
                      value={item.key}
                      onChange={(e) => updateVariable(item.id, 'key', e.target.value)}
                      className="h-8 font-mono text-[12px]"
                    />
                    <div className="relative">
                      <Input
                        type={item.showPlaintext ? 'text' : 'password'}
                        autoComplete="off"
                        placeholder={
                          item.isExisting && !item.value
                            ? '已安全保存（留空保持不变）'
                            : '输入变量值'
                        }
                        value={item.value}
                        onChange={(e) => updateVariable(item.id, 'value', e.target.value)}
                        className="h-8 pr-8 font-mono text-[12px]"
                      />
                      <button
                        type="button"
                        onClick={() => toggleVariableVisibility(item.id)}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        tabIndex={-1}
                        title={item.showPlaintext ? '隐藏明文' : '显示明文'}
                      >
                        {item.showPlaintext ? (
                          <EyeOff className="h-3.5 w-3.5" />
                        ) : (
                          <Eye className="h-3.5 w-3.5" />
                        )}
                      </button>
                    </div>
                    <IconButton
                      aria-label="删除变量"
                      type="button"
                      size="icon-sm"
                      tooltip="删除"
                      className="text-muted-foreground hover:text-destructive"
                      onClick={() => removeVariable(item.id)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </IconButton>
                  </div>
                ))}
              </div>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              取消
            </Button>
            <Button
              type="submit"
              disabled={saving || !id.trim() || !endpoint.trim()}
            >
              {saving ? '保存中...' : editing ? '保存配置' : '确认添加'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

function splitLines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((item) => item.trim())
    .filter(Boolean)
}

/** 格式化 MCP Catalog 状态标签 */
function formatCatalogStatus(status: McpServerView['catalogStatus']) {
  switch (status) {
    case 'fresh':
      return <span className="text-emerald-600 dark:text-emerald-400">已就绪</span>
    case 'stale':
      return <span className="text-amber-600 dark:text-amber-400">需重新探测</span>
    case 'missing':
    default:
      return <span className="text-orange-600 dark:text-orange-400">未探测 Tool</span>
  }
}

/** 格式化 MCP 连接状态标签 */
function formatConnectionStatus(status?: string) {
  switch (status) {
    case 'connected':
      return <span className="text-emerald-600 dark:text-emerald-400">已连接</span>
    case 'connecting':
      return <span className="text-blue-600 dark:text-blue-400">连接中</span>
    case 'retrying':
      return <span className="text-amber-600 dark:text-amber-400">重试中</span>
    case 'disconnected':
    default:
      return <span className="text-muted-foreground">未连接</span>
  }
}

/** 格式化 MCP OAuth 状态标签 */
function formatOAuthStatus(oauth?: McpOAuthStateSummary) {
  if (!oauth || !oauth.supported) {
    return <span className="text-muted-foreground">不适用（静态认证头）</span>
  }
  switch (oauth.status) {
    case 'authorized':
      return <span className="text-emerald-600 dark:text-emerald-400">已授权</span>
    case 'authorizing':
      return <span className="text-blue-600 dark:text-blue-400">授权中</span>
    case 'authorization_required':
      return <span className="text-amber-600 dark:text-amber-400">待授权</span>
    case 'not_configured':
    default:
      return <span className="text-muted-foreground">未配置</span>
  }
}

/** 将 Gateway MCP 错误转换为通俗易懂的中文指引 */
function formatMcpErrorMessage(message: string, code?: string): string {
  if (code === 'MCP_AUTH_REQUIRED' || message.includes('需要 OAuth 登录授权') || message.includes('需要认证或 OAuth')) {
    return '该 MCP 服务需要 OAuth 登录授权，请点击顶部「OAuth 授权」完成登录'
  }
  if (code === 'MCP_OAUTH_CALLBACK_INVALID') {
    return `OAuth 回调地址校验失败：${message}`
  }
  if (code === 'MCP_OAUTH_FAILED') {
    return `OAuth 授权失败：${message}`
  }
  if (
    code === 'MCP_CONFIG_INVALID' &&
    (message.includes('mcp.json') || message.includes('MCP config') || message.includes('MCP Server') || message.includes('Unknown MCP Server field'))
  ) {
    return `mcp.json 内容或文件权限不合法，已保留原配置：${message}`
  }
  if (message.includes('MCP tool discovery is required')) {
    return '启用服务前必须先完成 Tool 探测，请点击「刷新 Tool」或「立即探测」'
  }
  if (message.includes('MCP server configuration changed after discovery')) {
    return '服务配置在探测后发生变动，请先点击「刷新 Tool」更新工具目录'
  }
  if (message.includes('MCP credentials are still updating')) {
    return '凭据更新尚未完成，请先确认凭据更新'
  }
  if (message.includes('Required MCP credentials are missing')) {
    return '缺少必需的环境变量或凭据，请先在传输设置中配置凭据'
  }
  if (message.includes('MCP connection failed') || message.includes('ECONNREFUSED')) {
    return `MCP 服务连接失败：${message}`
  }
  if (message.includes('MCP server is being deleted')) {
    return 'MCP 服务正在删除中，无法执行该操作'
  }
  if (message.includes('MCP server version conflict')) {
    return '服务版本冲突，配置可能已被更新，已自动刷新最新状态'
  }
  return message
}
