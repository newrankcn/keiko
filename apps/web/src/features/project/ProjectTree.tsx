import { useState, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { ChevronDown, Folder, FolderOpen, FolderPlus, Plus, Pin } from 'lucide-react'
import type { Session } from '@keiko/protocol/domain'
import type { SidebarProjectViewProps } from '@keiko/protocol/extension'
import { IconButton } from '../../ui/icon-button.js'
import type { useRailSorting } from '../../ui/useRailSorting.js'
import { notificationStore } from '../../models/notifications/notification-store.js'
import { groupSidebarSessions } from '../../models/workspace/sidebar.js'
import { ProjectActionsMenu } from './ProjectActionsMenu.js'

const DEFAULT_VISIBLE_PROJECT_SESSIONS = 5

/** 内置项目树由宿主按单值槽位回退使用。操作菜单合并已启用扩展贡献。 */
export function ProjectTree({ snapshot, actions, getProjectActions, sorting, projectSortGroup, renderPinButton, renderSortHandle, renderSessionItem, pinnedProjects }: SidebarProjectViewProps & {
  sorting: ReturnType<typeof useRailSorting>; pinnedProjects: ReadonlySet<string>; projectSortGroup: (id: string) => string
  renderPinButton: (kind: 'projects', id: string) => ReactNode
  renderSortHandle: (id: string, group: string, title: string) => ReactNode
  renderSessionItem: (session: Session, indented?: boolean) => ReactNode
}) {
  const { currentSessionId, draftProjectId, searchQuery } = snapshot
  const { openCreateProject: onCreateProject, openEditProject: onEditProject, openDeleteProject: onDeleteProject, startNewSession: onStartNewSession } = actions
  const normalizedQuery = searchQuery.trim()
  const { projectGroups } = groupSidebarSessions(snapshot)
  const attentionBySession = useStore(notificationStore, (state) => state.attentionBySession)
  const unreadBySession = useStore(notificationStore, (state) => state.unreadBySession)
  const [collapsedProjects, setCollapsedProjects] = useState<Record<string, boolean>>({})
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>({})

  const toggleProjectCollapse = (projectId: string) => {
    if (normalizedQuery) return
    setCollapsedProjects((prev) => ({ ...prev, [projectId]: !prev[projectId] }))
  }

  const startProjectSession = (projectId: string) => {
    setCollapsedProjects((prev) => (prev[projectId] ? { ...prev, [projectId]: false } : prev))
    onStartNewSession(projectId)
  }

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between px-1.5 py-1 text-[12px] text-muted-foreground font-medium">
        <span>项目</span>
        {onCreateProject && (
          <IconButton
            aria-label="新建项目"
            tooltip="新建项目"
            size="icon-sm"
            className="h-5 w-5 text-muted-foreground hover:text-foreground"
            onClick={onCreateProject}
          >
            <FolderPlus className="h-3.5 w-3.5" />
          </IconButton>
        )}
      </div>

      {projectGroups.length === 0 ? (
        <div className="px-2 py-1.5 text-[12px] text-muted-foreground/80">
          {normalizedQuery ? '无匹配项目' : '暂无项目，点击右上角图标添加'}
        </div>
      ) : (
        <div className="space-y-3">
          {projectGroups.map(({ project, sessions: projSessions }) => {
            const isCollapsed = !normalizedQuery && Boolean(collapsedProjects[project.id])
            const showAll = Boolean(expandedProjects[project.id]) || Boolean(normalizedQuery)
            const visibleList = showAll
              ? projSessions
              : projSessions.slice(0, DEFAULT_VISIBLE_PROJECT_SESSIONS)
            const hasMore = !normalizedQuery && projSessions.length > DEFAULT_VISIBLE_PROJECT_SESSIONS
            const toggleLabel = isCollapsed ? '展开' : '收起'
            const isDraftForProject =
              currentSessionId === null && draftProjectId === project.id
            const hasCollapsedAlert = isCollapsed && projSessions.some((sess) => (
              Boolean(attentionBySession[sess.id]) ||
              snapshot.runStatuses[sess.id] === 'waiting_approval' ||
              snapshot.runStatuses[sess.id] === 'waiting_input' ||
              snapshot.runStatuses[sess.id] === 'interrupted' ||
              Boolean(unreadBySession[sess.id])
            ))

            return (
              <div key={project.id} className="space-y-0.5">
                {/* 项目标题行 */}
                <div
                  {...sorting.getItemProps(project.id, projectSortGroup(project.id))}
                  onClick={() => toggleProjectCollapse(project.id)}
                  className={`group flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl transition-[transform,background-color,color,box-shadow] duration-150 ease-[var(--ease-keiko-out)] active:scale-[0.985] motion-reduce:active:scale-100 ${
                    normalizedQuery ? 'cursor-default' : 'cursor-pointer'
                  } ${
                    isDraftForProject
                      ? 'bg-card text-foreground shadow-[var(--shadow-keiko-sm)] ring-1 ring-border/70 dark:bg-accent dark:ring-border'
                      : 'hover:bg-accent/60 text-foreground'
                  }`}
                >
                  <div className="flex flex-1 items-center gap-1.5 min-w-0">
                    {renderSortHandle(project.id, projectSortGroup(project.id), project.name)}
                    <IconButton
                      type="button"
                      aria-label={`${toggleLabel} ${project.name} 的会话列表`}
                      aria-expanded={!isCollapsed}
                      aria-disabled={Boolean(normalizedQuery)}
                      tooltip={normalizedQuery ? '搜索时自动展开会话列表' : `${toggleLabel}会话列表`}
                      size="icon-sm"
                      className="h-5 w-5 text-muted-foreground hover:text-foreground aria-disabled:cursor-default"
                      onClick={(event) => {
                        // 搜索期间不修改折叠偏好，同时阻止冒泡避免与标题行重复切换。
                        event.stopPropagation()
                        toggleProjectCollapse(project.id)
                      }}
                    >
                      {isCollapsed
                        ? <Folder aria-hidden="true" className="h-4 w-4 shrink-0" />
                        : <FolderOpen aria-hidden="true" className="h-4 w-4 shrink-0" />}
                    </IconButton>
                    {pinnedProjects.has(project.id) && <Pin aria-label="已置顶" className="h-3 w-3 shrink-0 text-muted-foreground" />}
                    <span
                      className="text-[13px] font-semibold truncate"
                      title={`${project.name} (${project.directory})`}
                    >
                      {project.name}
                    </span>
                    {hasCollapsedAlert && (
                      <span
                        title="包含待处理或未读会话"
                        className="h-2 w-2 shrink-0 rounded-full bg-amber-500"
                        aria-label="包含待处理或未读会话"
                      />
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    <span className="opacity-0 group-hover:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                      {renderPinButton('projects', project.id)}
                    </span>
                    <ProjectActionsMenu project={project}
                      onEdit={() => onEditProject(project.id)} onDelete={() => onDeleteProject(project.id)}
                      actions={getProjectActions(project)} />
                    <IconButton
                      aria-label={`在 ${project.name} 中新建会话`}
                      tooltip="在此项目下新建对话"
                      size="icon-sm"
                      className="h-5 w-5 text-muted-foreground hover:text-foreground"
                      onClick={(event) => {
                        event.stopPropagation()
                        startProjectSession(project.id)
                      }}
                    >
                      <Plus className="h-3.5 w-3.5" />
                    </IconButton>
                  </div>
                </div>

                {/* 项目下属会话 */}
                {!isCollapsed && (
                  <>
                    {visibleList.map((sess) => renderSessionItem(sess, true))}

                    {hasMore && (
                      <button
                        type="button"
                        aria-expanded={showAll}
                        onClick={() =>
                          setExpandedProjects((prev) => ({
                            ...prev,
                            [project.id]: !prev[project.id],
                          }))
                        }
                        className="flex w-full items-center gap-1.5 rounded-xl pl-5 pr-2 py-1.5 text-left text-[12px] text-muted-foreground transition-[background-color,color] duration-150 ease-[var(--ease-keiko-out)] hover:bg-accent/60 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/20 cursor-pointer"
                      >
                        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                          <ChevronDown
                            aria-hidden="true"
                            className={`h-3.5 w-3.5 transition-transform duration-150 ease-[var(--ease-keiko-out)] motion-reduce:transition-none ${
                              showAll ? 'rotate-180' : ''
                            }`}
                          />
                        </span>
                        <span className="truncate">
                          {showAll ? (
                            '收起显示'
                          ) : (
                            <>
                              展开显示
                              <span className="ml-1 tabular-nums text-muted-foreground/75">
                                ({projSessions.length}条)
                              </span>
                            </>
                          )}
                        </span>
                      </button>
                    )}
                  </>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
