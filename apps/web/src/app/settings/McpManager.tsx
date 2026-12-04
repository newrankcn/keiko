import React, { useCallback, useEffect, useMemo, useState } from 'react'
import type { CreateMcpServerInput, McpServerView } from '@keiko/protocol/gateway'
import type { McpProtocolMode, McpToolDescriptor, McpTransportConfig } from '@keiko/protocol/domain'
import { ArrowLeft, KeyRound, Plus, Power, RefreshCw, Save, TestTube2, Trash2 } from 'lucide-react'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'
import { Card, CardContent, CardHeader, CardTitle } from '../../ui/card.js'
import {
  createMcpServer,
  deleteMcpServer,
  discoverMcpTools,
  listMcpServers,
  listMcpTools,
  testMcpServer,
  updateMcpServer,
} from '../../models/gateway/api.js'
import { toast } from 'sonner'

type TransportType = McpTransportConfig['type']

/** MCP Server、Tool Catalog 与凭据的完整管理界面。 */
export function McpManager({ onClose }: { onClose: () => void }) {
  const [servers, setServers] = useState<McpServerView[]>([])
  const [selectedId, setSelectedId] = useState<string>()
  const [tools, setTools] = useState<McpToolDescriptor[]>([])
  const [busy, setBusy] = useState(false)
  const [createType, setCreateType] = useState<TransportType>('streamable-http')
  const [createProtocol, setCreateProtocol] = useState<McpProtocolMode>('auto')
  const [newId, setNewId] = useState('')
  const [newName, setNewName] = useState('')
  const [newEndpoint, setNewEndpoint] = useState('https://')
  const [newArgs, setNewArgs] = useState('')
  const [newCredentialKeys, setNewCredentialKeys] = useState('')
  const [editType, setEditType] = useState<TransportType>('streamable-http')
  const [editProtocol, setEditProtocol] = useState<McpProtocolMode>('auto')
  const [editName, setEditName] = useState('')
  const [editEndpoint, setEditEndpoint] = useState('')
  const [editArgs, setEditArgs] = useState('')
  const [editCredentialKeys, setEditCredentialKeys] = useState('')
  const [credentialValues, setCredentialValues] = useState<Record<string, string>>({})

  const selected = useMemo(
    () => servers.find((server) => server.id === selectedId) ?? servers[0],
    [servers, selectedId],
  )

  const refreshServers = useCallback(async () => {
    const loaded = await listMcpServers()
    setServers(loaded)
    setSelectedId((current) => current && loaded.some((server) => server.id === current) ? current : loaded[0]?.id)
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
    setEditType(selected.transport.type)
    setEditProtocol(selected.transport.protocol ?? 'auto')
    setEditName(selected.name)
    setEditEndpoint(selected.transport.type === 'stdio' ? selected.transport.command : selected.transport.url)
    setEditArgs(selected.transport.type === 'stdio' ? selected.transport.args.join('\n') : '')
    setEditCredentialKeys((selected.transport.type === 'stdio' ? selected.transport.environmentKeys : selected.transport.headerKeys).join('\n'))
    setCredentialValues({})
    listMcpTools(selected.id)
      .then((result) => { if (!cancelled) setTools(result.tools) })
      .catch(() => { if (!cancelled) setTools([]) })
    return () => { cancelled = true }
  }, [selected])

  const runBusy = async (operation: () => Promise<void>) => {
    setBusy(true)
    try {
      await operation()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
      await refreshServers().catch(() => undefined)
    } finally {
      setBusy(false)
    }
  }

  const replaceServer = (server: McpServerView) => {
    setServers((items) => items.map((item) => item.id === server.id ? server : item))
  }

  const create = async () => runBusy(async () => {
    const credentialKeys = splitLines(newCredentialKeys)
    const protocolOption = createProtocol === '2026-07-28' ? { protocol: createProtocol } : {}
    const transport: McpTransportConfig = createType === 'stdio'
      ? { type: 'stdio', command: newEndpoint, args: splitLines(newArgs), environmentKeys: credentialKeys, ...protocolOption }
      : { type: 'streamable-http', url: newEndpoint, headerKeys: credentialKeys, ...protocolOption }
    const input: CreateMcpServerInput = { id: newId, name: newName, transport }
    const server = await createMcpServer(input)
    setServers((items) => [...items, server])
    setSelectedId(server.id)
    setCreateProtocol('auto')
    setNewId('')
    setNewName('')
    setNewEndpoint(createType === 'stdio' ? '' : 'https://')
    setNewArgs('')
    setNewCredentialKeys('')
  })

  const saveConfiguration = async () => {
    if (!selected) return
    await runBusy(async () => {
      const credentialKeys = splitLines(editCredentialKeys)
      const protocolOption = editProtocol === '2026-07-28' ? { protocol: editProtocol } : {}
      const transport: McpTransportConfig = editType === 'stdio'
        ? { type: 'stdio', command: editEndpoint, args: splitLines(editArgs), environmentKeys: credentialKeys, ...protocolOption }
        : { type: 'streamable-http', url: editEndpoint, headerKeys: credentialKeys, ...protocolOption }
      replaceServer(await updateMcpServer(selected.id, { expectedVersion: selected.version, name: editName, transport }))
      toast.success('连接配置已保存')
    })
  }

  const saveCredentials = async () => {
    if (!selected) return
    const keys = selected.transport.type === 'stdio' ? selected.transport.environmentKeys : selected.transport.headerKeys
    if (keys.some((key) => !credentialValue(credentialValues, key))) {
      toast.error('请填写全部凭据字段')
      return
    }
    await runBusy(async () => {
      replaceServer(await updateMcpServer(selected.id, {
        expectedVersion: selected.version,
        credentials: Object.fromEntries(keys.map((key) => [key, credentialValue(credentialValues, key)])),
      }))
      setCredentialValues({})
      toast.success('凭据已更新，需重新刷新 Tool')
    })
  }

  const clearCredentials = async () => {
    if (!selected || !window.confirm('确认删除此 Server 已保存的全部凭据？')) return
    await runBusy(async () => {
      replaceServer(await updateMcpServer(selected.id, {
        expectedVersion: selected.version,
        credentials: null,
      }))
      setCredentialValues({})
      toast.success('凭据已删除，需重新刷新 Tool')
    })
  }

  const testConnection = async () => {
    if (!selected) return
    await runBusy(async () => {
      const result = await testMcpServer(selected.id)
      toast.success(`连接成功（协议版本 ${result.protocolVersion}${result.serverName ? ` · ${result.serverName}` : ''}）`)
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
        toast.warning(`已发现 ${result.tools.length} 个 Tool，跳过 ${result.warnings.length} 个不兼容定义`)
      } else {
        toast.success(`已发现 ${result.tools.length} 个 Tool`)
      }
    })
  }

  const toggle = async () => {
    if (!selected) return
    if (selected.enabled && !window.confirm('禁用后，尚未发送的 MCP 调用会立即被拒绝。确认禁用？')) return
    await runBusy(async () => replaceServer(await updateMcpServer(selected.id, {
      expectedVersion: selected.version,
      enabled: !selected.enabled,
    })))
  }

  const remove = async () => {
    if (!selected || !window.confirm('删除会清理 Server 配置、Tool 缓存和凭据。确认删除？')) return
    await runBusy(async () => {
      await deleteMcpServer(selected.id, selected.version)
      setServers((items) => items.filter((item) => item.id !== selected.id))
      setSelectedId(undefined)
    })
  }

  const selectedCredentialKeys = selected
    ? selected.transport.type === 'stdio' ? selected.transport.environmentKeys : selected.transport.headerKeys
    : []
  return (
    <div className="h-full overflow-auto p-4 md:p-6 space-y-5">
      <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
        <div><h1 className="text-xl font-semibold">MCP 管理</h1><p className="text-sm text-muted-foreground">Server、Tool Catalog 与连接凭据</p></div>
        <Button variant="outline" onClick={onClose}><ArrowLeft className="h-4 w-4" />返回任务台</Button>
      </div>

      <div className="grid gap-5 lg:grid-cols-[300px_minmax(0,1fr)]">
        <Card>
          <CardHeader><CardTitle>Server</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <div className="space-y-2">
              {servers.map((server) => (
                <button key={server.id} disabled={busy} className={`w-full border p-3 rounded text-left disabled:opacity-60 ${selected?.id === server.id ? 'border-primary bg-accent' : 'border-border'}`} onClick={() => setSelectedId(server.id)}>
                  <div className="font-medium truncate">{server.name}</div>
                  <div className="text-xs text-muted-foreground mt-1">{server.transport.type} · {server.enabled ? '已启用' : '已禁用'} · {server.connectionStatus === 'connected' ? '已连接' : '未连接'}</div>
                </button>
              ))}
            </div>
            <div className="border-t pt-3 space-y-2">
              <div className="grid grid-cols-2 gap-1 rounded border p-1">
                <Button size="sm" variant={createType === 'streamable-http' ? 'secondary' : 'ghost'} onClick={() => { setCreateType('streamable-http'); setNewEndpoint('https://') }}>HTTP</Button>
                <Button size="sm" variant={createType === 'stdio' ? 'secondary' : 'ghost'} onClick={() => { setCreateType('stdio'); setNewEndpoint('') }}>stdio</Button>
              </div>
              <Input placeholder="Server ID" value={newId} onChange={(event) => setNewId(event.target.value)} />
              <Input placeholder="显示名称" value={newName} onChange={(event) => setNewName(event.target.value)} />
              <Input placeholder={createType === 'stdio' ? '可执行命令（参数填在下方）' : 'Streamable HTTP URL'} value={newEndpoint} onChange={(event) => setNewEndpoint(event.target.value)} />
              {createType === 'stdio' && <textarea className="min-h-20 w-full rounded border bg-background p-2 text-sm" placeholder="参数，每行一个" value={newArgs} onChange={(event) => setNewArgs(event.target.value)} />}
              <select aria-label="新增 MCP 协议版本" value={createProtocol} onChange={(event) => setCreateProtocol(event.target.value as McpProtocolMode)} className="h-9 w-full rounded border border-input bg-background px-2 text-sm">
                <option value="auto">协议：自动协商（默认）</option>
                <option value="2026-07-28">协议：MCP 2026-07-28（无状态）</option>
              </select>
              <textarea className="min-h-16 w-full rounded border bg-background p-2 text-sm" placeholder={`${createType === 'stdio' ? '环境变量' : 'Header'} 字段名，每行一个`} value={newCredentialKeys} onChange={(event) => setNewCredentialKeys(event.target.value)} />
              <Button className="w-full" onClick={create} disabled={busy || !newId || !newName || !newEndpoint}><Plus className="h-4 w-4" />新增 Server</Button>
            </div>
          </CardContent>
        </Card>

        <div className="min-w-0 space-y-5">
          {!selected ? <div className="py-16 text-center text-muted-foreground">还没有 MCP Server</div> : <>
            <Card>
              <CardHeader><CardTitle>{selected.name}</CardTitle></CardHeader>
              <CardContent className="space-y-4">
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={testConnection} disabled={busy}><TestTube2 className="h-4 w-4" />测试</Button>
                  <Button variant="outline" onClick={discover} disabled={busy}><RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} />刷新 Tool</Button>
                  <Button variant="outline" onClick={toggle} disabled={busy}><Power className="h-4 w-4" />{selected.enabled ? '禁用' : '启用'}</Button>
                  <Button variant="destructive" onClick={remove} disabled={busy}><Trash2 className="h-4 w-4" />删除</Button>
                </div>
                <div className="text-sm text-muted-foreground">Catalog：{selected.catalogStatus} · 连接：{selected.connectionStatus} · 凭据：{selected.hasCredentials ? '已配置' : '未配置'}</div>
                <div className="grid grid-cols-2 gap-1 rounded border p-1">
                  <Button size="sm" variant={editType === 'streamable-http' ? 'secondary' : 'ghost'} onClick={() => { setEditType('streamable-http'); setEditEndpoint(selected.transport.type === 'streamable-http' ? selected.transport.url : 'https://'); setEditArgs(''); setEditCredentialKeys(selected.transport.type === 'streamable-http' ? selected.transport.headerKeys.join('\n') : '') }} disabled={busy}>HTTP</Button>
                  <Button size="sm" variant={editType === 'stdio' ? 'secondary' : 'ghost'} onClick={() => { setEditType('stdio'); setEditEndpoint(selected.transport.type === 'stdio' ? selected.transport.command : ''); setEditArgs(selected.transport.type === 'stdio' ? selected.transport.args.join('\n') : ''); setEditCredentialKeys(selected.transport.type === 'stdio' ? selected.transport.environmentKeys.join('\n') : '') }} disabled={busy}>stdio</Button>
                </div>
                <div className="grid gap-3 md:grid-cols-2">
                  <Input value={editName} onChange={(event) => setEditName(event.target.value)} aria-label="显示名称" />
                  <Input value={editEndpoint} onChange={(event) => setEditEndpoint(event.target.value)} aria-label={editType === 'stdio' ? '命令' : 'URL'} />
                </div>
                {editType === 'stdio' && <textarea className="min-h-20 w-full rounded border bg-background p-2 text-sm" value={editArgs} onChange={(event) => setEditArgs(event.target.value)} aria-label="stdio 参数" />}
                <select aria-label="编辑 MCP 协议版本" value={editProtocol} onChange={(event) => setEditProtocol(event.target.value as McpProtocolMode)} disabled={busy} className="h-9 w-full rounded border border-input bg-background px-2 text-sm">
                  <option value="auto">协议：自动协商（默认）</option>
                  <option value="2026-07-28">协议：MCP 2026-07-28（无状态）</option>
                </select>
                <textarea className="min-h-16 w-full rounded border bg-background p-2 text-sm" value={editCredentialKeys} onChange={(event) => setEditCredentialKeys(event.target.value)} aria-label="凭据字段名" />
                <Button variant="outline" onClick={saveConfiguration} disabled={busy}><Save className="h-4 w-4" />保存连接配置</Button>
              </CardContent>
            </Card>

            {(selectedCredentialKeys.length > 0 || selected.hasCredentials) && <Card>
              <CardHeader><CardTitle>凭据</CardTitle></CardHeader>
              <CardContent className="space-y-3">
                {selectedCredentialKeys.map((key) => <Input key={key} type="password" autoComplete="off" placeholder={`${key}${selected.hasCredentials ? '（已配置）' : ''}`} value={credentialValue(credentialValues, key)} onChange={(event) => setCredentialValues((values) => ({ ...values, [key]: event.target.value }))} />)}
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={saveCredentials} disabled={busy}><KeyRound className="h-4 w-4" />更新凭据</Button>
                  {selected.hasCredentials && <Button variant="outline" onClick={clearCredentials} disabled={busy}><Trash2 className="h-4 w-4" />删除凭据</Button>}
                </div>
              </CardContent>
            </Card>}

            <Card>
              <CardHeader><CardTitle>Tool 目录</CardTitle></CardHeader>
              <CardContent className="space-y-3">
                {tools.length === 0 ? <div className="py-8 text-center text-sm text-muted-foreground">尚未发现 Tool</div> : tools.map((tool) => (
                  <div key={tool.name} className="border-t pt-3 first:border-t-0 first:pt-0">
                    <div className="font-medium break-all">{tool.title ?? tool.name}</div>
                    <div className="text-sm text-muted-foreground mt-1">{tool.description || '无描述'}</div>
                    <div className="text-xs text-muted-foreground mt-1">更新于 {new Date(tool.discoveredAt).toLocaleString()}</div>
                    {tool.annotations && <div className="text-xs text-muted-foreground mt-1 break-all">Annotation：{JSON.stringify(tool.annotations)}</div>}
                  </div>
                ))}
              </CardContent>
            </Card>
          </>}
        </div>
      </div>
    </div>
  )
}

function splitLines(value: string): string[] {
  return value.split(/\r?\n/).map((item) => item.trim()).filter(Boolean)
}

function credentialValue(values: Record<string, string>, key: string): string {
  return Object.hasOwn(values, key) ? values[key] : ''
}
