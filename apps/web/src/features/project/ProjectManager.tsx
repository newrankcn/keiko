import { useEffect, useState, type ComponentType } from 'react'
import type { FormEvent } from 'react'
import type { AgentSummary, Project, RunStatus, Session, UpdateProjectInput } from '../../models/types.js'
import { createProject, deleteProject, getProject, updateProject } from '../../models/gateway/api.js'
import { getVersionConflictMessage, isVersionConflictError } from '../../models/gateway/version-conflict.js'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../../ui/dialog.js'
import { Button } from '../../ui/button.js'
import { Input } from '../../ui/input.js'
import { VersionConflictBanner } from '../../ui/version-conflict-banner.js'
import type { DirectoryPickerProps } from '../../models/gateway/directory-picker.js'
import { toast } from 'sonner'
import { Folder, Plus, X } from 'lucide-react'

interface ProjectManagerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 侧栏直接编辑时固定项目初值；省略则展示新建表单。 */
  initialProject?: Project | null
  /** 侧栏删除入口直接展示确认，取消时关闭；编辑页共用删除流程。 */
  initialAction?: 'edit' | 'delete'
  agents: AgentSummary[]
  /** 用于在确认前识别进行中的关联会话；服务端仍会再检查一次。 */
  sessions: Session[]
  runStatuses: Record<string, RunStatus | null>
  onSaved: (project: Project) => void
  onDeleted: (projectId: string) => void
  /** 窄屏抽屉内触发弹窗时，原按钮随抽屉卸载，交由宿主在关闭后回退焦点。 */
  onCloseAutoFocus?: (event: Event) => void
  DirectoryPicker: ComponentType<DirectoryPickerProps>
}

const ACTIVE_RUN_STATUSES = new Set<RunStatus>(['pending', 'running', 'waiting_approval', 'waiting_input', 'interrupted', 'cancelling'])

function sessionReferencesProject(session: Session, projectId: string): boolean {
  return session.projectId === projectId
}

function sessionRunStatus(session: Session, runStatuses: Record<string, RunStatus | null>): RunStatus | null {
  if (session.id in runStatuses) return runStatuses[session.id] ?? null
  return (session as Session & { activeRunStatus?: RunStatus | null }).activeRunStatus ?? null
}

/** 项目新建与编辑弹窗；登记现有目录，编辑不改变会话归属。删除时移除空闲归属会话，进行中的关联会话会阻止删除。 */
export function ProjectManager({ open, onOpenChange, initialProject, initialAction = 'edit', agents, sessions, runStatuses, onSaved, onDeleted, onCloseAutoFocus, DirectoryPicker }: ProjectManagerProps) {
  const [editing, setEditing] = useState<Project | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [directory, setDirectory] = useState('')
  const [additionalDirectories, setAdditionalDirectories] = useState<string[]>([])
  const [folderPath, setFolderPath] = useState('')
  const [agentId, setAgentId] = useState('')
  const [busy, setBusy] = useState(false)
  const [pickingDirectory, setPickingDirectory] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null)
  const [versionConflict, setVersionConflict] = useState(false)

  function edit(project: Project | null) {
    setEditing(project)
    setName(project?.name ?? '')
    setDescription(project?.description ?? '')
    setDirectory(project?.directory ?? '')
    setAdditionalDirectories([...(project?.additionalDirectories ?? [])])
    setFolderPath('')
    setPickingDirectory(false)
    setAgentId(project?.agentId ?? '')
    setDeleteTarget(null)
    setVersionConflict(false)
  }

  /** 冲突后按服务端最新数据刷新当前项目并同步外层列表；若已被删除则关闭弹窗。 */
  async function refreshLatestProject() {
    const target = deleteTarget ?? editing
    if (!target) return
    try {
      const latest = await getProject(target.id)
      onSaved(latest)
      if (deleteTarget) {
        setDeleteTarget(latest)
        setEditing(latest)
        setVersionConflict(false)
      } else {
        edit(latest)
      }
      toast.success('已刷新最新项目数据')
    } catch (error) {
      if ((error as { code?: string }).code === 'PROJECT_NOT_FOUND') {
        onDeleted(target.id)
        onOpenChange(false)
        toast.info('该项目已被其他操作删除')
      } else {
        toast.error(`刷新项目失败: ${(error as Error).message}`)
      }
    }
  }

  useEffect(() => {
    if (!open) return
    edit(initialProject ?? null)
    if (initialAction === 'delete' && initialProject) setDeleteTarget(initialProject)
  }, [open, initialProject, initialAction])

  /** 首个文件夹作为主要目录；重复路径由表单预防，真实路径由服务端统一去重。 */
  function addDirectory(value: string) {
    const selected = value.trim()
    if (!selected) return
    if (selected !== directory && !additionalDirectories.includes(selected)) {
      if (directory) setAdditionalDirectories([...additionalDirectories, selected])
      else setDirectory(selected)
    }
    if (!name.trim()) setName(selected.split(/[\\/]/).filter(Boolean).at(-1) ?? '')
    setFolderPath('')
  }

  /** 切换主要文件夹时保留原主要目录，用户可随后将其移除。 */
  function makePrimary(selected: string) {
    setAdditionalDirectories([directory, ...additionalDirectories].filter((item) => item !== selected))
    setDirectory(selected)
  }

  /** 编辑仅提交与打开表单时不同的字段，保留未编辑资料的并发更新。 */
  async function save(event: FormEvent) {
    event.preventDefault()
    const folders = [...new Set([directory, ...additionalDirectories, folderPath.trim()].filter(Boolean))]
    const [primary, ...additional] = folders
    if (busy || !name.trim() || !primary) return
    setBusy(true)
    try {
      let project: Project
      if (editing) {
        const input: UpdateProjectInput = {}
        if (name.trim() !== editing.name) input.name = name.trim()
        if (description.trim() !== (editing.description ?? '')) input.description = description.trim() || null
        if (primary !== editing.directory) input.directory = primary
        if (JSON.stringify(additional) !== JSON.stringify(editing.additionalDirectories ?? [])) input.additionalDirectories = additional
        if (agentId !== (editing.agentId ?? '')) input.agentId = agentId || null
        if (!Object.keys(input).length) {
          onOpenChange(false)
          return
        }
        project = await updateProject(editing.id, input, editing.revision)
      } else {
        project = await createProject({ name: name.trim(), directory: primary,
          ...(additional.length ? { additionalDirectories: additional } : {}),
          ...(description.trim() ? { description: description.trim() } : {}),
          ...(agentId ? { agentId } : {}),
        })
      }
      setVersionConflict(false)
      onSaved(project)
      onOpenChange(false)
      toast.success(editing ? '项目已更新' : '项目已创建')
    } catch (error) {
      if (isVersionConflictError(error)) {
        setVersionConflict(true)
        toast.error(getVersionConflictMessage('项目资料'))
      } else {
        toast.error((error as { code?: string }).code === 'PROJECT_IN_USE'
          ? '项目仍有关联会话，不能修改适用的智能体。'
          : `保存项目失败: ${(error as Error).message}`)
      }
    } finally { setBusy(false) }
  }

  const deleteBlocked = Boolean(deleteTarget && sessions.some((session) => {
    const status = sessionRunStatus(session, runStatuses)
    return sessionReferencesProject(session, deleteTarget.id) && status !== null && ACTIVE_RUN_STATUSES.has(status)
  }))

  /** 确认后删除项目及其空闲归属会话；进行中的关联会话保留确认界面并拒绝删除。 */
  async function remove() {
    if (!deleteTarget || busy || deleteBlocked) return
    setBusy(true)
    try {
      await deleteProject(deleteTarget.id, deleteTarget.revision)
      setVersionConflict(false)
      onDeleted(deleteTarget.id)
      if (editing?.id === deleteTarget.id) edit(null)
      setDeleteTarget(null)
      onOpenChange(false)
      toast.success('项目已删除')
    } catch (error) {
      if (isVersionConflictError(error)) {
        setVersionConflict(true)
        toast.error(getVersionConflictMessage('项目资料'))
      } else {
        toast.error((error as { code?: string }).code === 'SESSION_BUSY'
          ? '仍有进行中的会话，无法删除项目。请先停止任务。'
          : `删除项目失败: ${(error as Error).message}`)
      }
    } finally { setBusy(false) }
  }

  return <Dialog open={open} onOpenChange={(value) => { if (!busy) onOpenChange(value) }}>
    <DialogContent onCloseAutoFocus={onCloseAutoFocus} className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
      <DialogHeader>
        <DialogTitle>{deleteTarget ? '删除项目' : initialProject ? '编辑项目' : '新建项目'}</DialogTitle>
        <DialogDescription>{deleteTarget
          ? deleteBlocked
            ? `项目「${deleteTarget.name}」仍有进行中的会话，请先停止任务后再删除。`
            : `确认删除项目「${deleteTarget.name}」？归属该项目的会话会一并删除，本地文件夹会保留。`
          : initialProject ? '修改项目名称、简介、文件夹和适用的智能体，保存后生效。' : '为项目添加多个文件夹，主要文件夹用于默认工作目录。'}</DialogDescription>
      </DialogHeader>
      {versionConflict && <VersionConflictBanner
        message={getVersionConflictMessage('项目资料')}
        disabled={busy}
        onRefresh={refreshLatestProject}
      />}
      {deleteTarget && <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" disabled={busy} autoFocus onClick={() => {
          if (initialAction === 'delete') onOpenChange(false)
          else setDeleteTarget(null)
        }}>取消</Button>
        <Button type="button" variant="destructive" disabled={busy || deleteBlocked} onClick={() => void remove()}>{busy ? '删除中…' : '确认删除'}</Button>
      </div>}
      {!deleteTarget && <form onSubmit={save} className="space-y-3">
        <label className="block text-xs space-y-1">名称
          <Input required maxLength={100} value={name} disabled={busy} onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="block text-xs space-y-1">简介
          <Input maxLength={500} value={description} disabled={busy} onChange={(event) => setDescription(event.target.value)} />
        </label>
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs">项目文件夹</span>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setPickingDirectory(true)}>
              <Plus className="mr-1 h-3.5 w-3.5" />添加文件夹
            </Button>
          </div>
          {directory && [directory, ...additionalDirectories].map((folder) => {
            const primary = folder === directory
            const label = folder.split(/[\\/]/).filter(Boolean).at(-1) || folder
            return <div key={folder} className="flex min-h-11 items-center gap-2 rounded-lg bg-secondary/60 px-3 py-2">
              <Folder aria-hidden="true" className="h-4 w-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate text-sm" title={folder}>{label}</span>
              {primary ? <span className="shrink-0 rounded-full border border-primary px-1.5 py-0.5 text-xs text-primary">主要</span>
                : <div className="ml-auto flex shrink-0 items-center gap-1">
                  <button type="button" disabled={busy} onClick={() => makePrimary(folder)} aria-label={`将 ${label} 设为主要文件夹`}
                    className="rounded px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50">设为主要</button>
                  <button type="button" disabled={busy} onClick={() => setAdditionalDirectories(additionalDirectories.filter((item) => item !== folder))}
                    aria-label={`移除文件夹 ${label}`} title={`移除 ${folder}`}
                    className="rounded p-1 hover:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"><X className="h-3.5 w-3.5" /></button>
                </div>}
            </div>
          })}
          <div className="flex gap-2">
            <Input aria-label="文件夹绝对路径" value={folderPath} disabled={busy} onChange={(event) => setFolderPath(event.target.value)}
              onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) { event.preventDefault(); addDirectory(folderPath) } }} placeholder="输入服务器文件夹绝对路径" />
            <Button type="button" variant="outline" disabled={busy || !folderPath.trim()} onClick={() => addDirectory(folderPath)}>添加</Button>
          </div>
          <p className="text-xs text-muted-foreground">任务默认在主要文件夹执行，可访问全部项目文件夹。移除文件夹会保留本地文件。</p>
        </div>
        {editing && (directory !== editing.directory || JSON.stringify(additionalDirectories) !== JSON.stringify(editing.additionalDirectories ?? [])) && <p className="text-xs text-muted-foreground">
          保存后，关联会话的后续任务使用新的文件夹设置，已有任务继续使用原设置。
        </p>}
        <label className="block text-xs space-y-1">适用的智能体
          <select value={agentId} disabled={busy} onChange={(event) => setAgentId(event.target.value)}
            className="w-full h-9 rounded border border-input bg-background px-2 text-sm">
            <option value="">所有智能体共享</option>
            {agentId && !agents.some((agent) => agent.id === agentId) && <option value={agentId}>{agentId}（当前不可用）</option>}
            {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name || agent.id}</option>)}
          </select>
        </label>
        <div className="flex justify-end gap-2">
          {editing && <Button type="button" variant="ghost" className="mr-auto text-destructive hover:text-destructive"
            disabled={busy} onClick={() => setDeleteTarget(editing)}>删除项目</Button>}
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>取消</Button>
          <Button type="submit" disabled={busy || !name.trim() || !(directory || folderPath.trim())}>{busy ? '保存中…' : editing ? '保存修改' : '创建项目'}</Button>
        </div>
      </form>}
      {open && pickingDirectory && <DirectoryPicker title="选择项目文件夹" initialPath={folderPath.trim() || directory}
        onSelect={addDirectory} onClose={() => setPickingDirectory(false)} />}
    </DialogContent>
  </Dialog>
}
