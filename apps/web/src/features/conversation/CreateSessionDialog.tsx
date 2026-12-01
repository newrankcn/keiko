import React, { useEffect, useMemo, useState } from 'react'
import type { AgentSummary, Project, Session } from '../../models/types.js'
import { Bot, CheckCircle2, Loader2, Sparkles } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../ui/dialog.js'
import { Button } from '../../ui/button.js'
import { createSession } from '../../models/gateway/api.js'
import type { ComponentType } from 'react'
import type { ProjectWorktreePickerInput } from '../../models/workspace/worktree-picker.js'
import { toast } from 'sonner'

export interface CreateSessionDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  agents: AgentSummary[]
  projects?: Project[]
  WorktreePicker: ComponentType<ProjectWorktreePickerInput>
  defaultProjectId?: string | null
  defaultAgentId?: string
  onSessionCreated: (session: Session) => void
  isGatewayHealthy: boolean
}

/**
 * 新建会话弹窗。
 * 固定负责的 Agent 与可选项目归属；默认目录由服务端解析。
 */
export function CreateSessionDialog({
  open,
  onOpenChange,
  agents,
  projects = [],
  WorktreePicker,
  defaultProjectId,
  defaultAgentId,
  onSessionCreated,
  isGatewayHealthy,
}: CreateSessionDialogProps) {
  const [selectedProjectId, setSelectedProjectId] = useState('')
  const [selectedAgentId, setSelectedAgentId] = useState('')
  const [workDirectory, setWorkDirectory] = useState<string | null>(null)
  useEffect(() => { setWorkDirectory(null) }, [open, selectedProjectId])
  const project = projects.find((item) => item.id === selectedProjectId)
  const projectAgentId = project?.agentId
  const availableAgents = useMemo(
    () => (projectAgentId ? agents.filter((agent) => agent.id === projectAgentId) : agents),
    [agents, projectAgentId],
  )

  useEffect(() => {
    if (open) setSelectedProjectId(defaultProjectId ?? '')
  }, [open, defaultProjectId])
  const [isSubmitting, setIsSubmitting] = useState(false)

  useEffect(() => {
    if (
      open &&
      (!selectedAgentId || !availableAgents.some((agent) => agent.id === selectedAgentId))
    ) {
      setSelectedAgentId(availableAgents.find((agent) => agent.id === defaultAgentId)?.id || availableAgents[0]?.id || '')
    }
  }, [open, availableAgents, defaultAgentId, selectedAgentId])

  const handleCreateSession = async () => {
    if (!selectedAgentId) {
      toast.error('请选择负责处理的智能体')
      return
    }

    setIsSubmitting(true)
    try {
      const session = await createSession({ agentId: selectedAgentId,
        projectId: selectedProjectId || null, workDirectory,
      })
      onSessionCreated(session)
      onOpenChange(false)
      toast.success('会话创建成功')
    } catch (error) {
      toast.error(`创建会话失败: ${(error as Error).message}`)
    } finally {
      setIsSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[540px]">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Sparkles className="h-5 w-5 text-primary" />
            新建智能体会话
          </DialogTitle>
          <DialogDescription>
            选择项目和负责的智能体。发送消息时自动使用项目目录，未归组会话使用智能体默认目录。
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-2">
          <label className="text-xs font-semibold" htmlFor="session-project">所属项目</label>
          <select id="session-project" value={selectedProjectId} onChange={(event) => setSelectedProjectId(event.target.value)}
            disabled={isSubmitting} className="w-full h-9 rounded border border-input bg-background px-2 text-sm">
            <option value="">未归组会话</option>
            {projects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          {project && <div className="text-xs text-muted-foreground break-all">{workDirectory ?? project.directory}</div>}
          {project && <WorktreePicker key={project.id} project={project} selectedPath={workDirectory}
            disabled={isSubmitting || !isGatewayHealthy} onSelect={setWorkDirectory} />}
        </div>
        <div className="py-2">
          <label className="text-xs font-semibold text-foreground uppercase tracking-wider block mb-2">
            选择负责的智能体 (Agent)
          </label>
          {availableAgents.length === 0 ? (
            <div className="text-xs text-muted-foreground p-3 rounded-md bg-secondary border border-border">
              当前 Gateway 没有可用智能体。
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {availableAgents.map((agent) => {
                const isSelected = selectedAgentId === agent.id
                return (
                  <button
                    type="button"
                    key={agent.id}
                    onClick={() => setSelectedAgentId(agent.id)}
                    className={`relative p-3 rounded-lg border text-left transition-all ${
                      isSelected
                        ? 'border-primary bg-primary/5 shadow-xs ring-1 ring-primary'
                        : 'border-border hover:border-primary/50 bg-card'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-1">
                      <div className="flex items-center gap-2">
                        <div
                          className={`p-1.5 rounded-md ${
                            isSelected
                              ? 'bg-primary text-primary-foreground'
                              : 'bg-secondary text-foreground'
                          }`}
                        >
                          <Bot className="h-4 w-4" />
                        </div>
                        <div>
                          <div className="font-semibold text-sm text-foreground">
                            {agent.name || agent.id}
                          </div>
                          <div className="font-mono text-[11px] text-muted-foreground">
                            agent:{agent.id}
                          </div>
                        </div>
                      </div>
                      {isSelected && (
                        <CheckCircle2 className="h-4 w-4 text-primary shrink-0" />
                      )}
                    </div>
                    <div className="mt-2 text-[11px] text-muted-foreground truncate">
                      模型: <span className="font-mono">{agent.modelId}</span>
                    </div>
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <DialogFooter className="gap-2 sm:gap-0">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
            disabled={isSubmitting}
          >
            取消
          </Button>
          <Button
            type="button"
            onClick={handleCreateSession}
            disabled={isSubmitting || !isGatewayHealthy || !availableAgents.some((agent) => agent.id === selectedAgentId) || !!selectedProjectId && !project}
            className="gap-1.5"
          >
            {isSubmitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            创建并开启对话
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
