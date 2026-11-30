import { createHash, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { worktreeDirectoryName, type AgentCatalog, type CreateProjectWorktreeInput, type GitWorktree, type Project, type ProjectWorktrees, type RemoveProjectWorktreeInput, type SessionStore, type WorktreeRemovalPreview } from '@keiko/protocol'
import { readGitWorktrees, resolveGitWorktree, runWorktreeGit, withWorktreeRepository, worktreeError, worktreeRepository, type WorkspaceService } from '@keiko/workspace'
import { canonicalFuturePath, containsPath, ignoredFileSignatures, validateWorktreeTarget } from './worktree-paths.js'

/** 协调显式 Git 管理与跨 Agent 的目录引用；删除先关闭新引用，再复核完整状态。 */
export class ProjectWorktreeService {
  private readonly removing = new Set<string>()
  private readonly users = new Set<string>()

  constructor(
    private readonly store: SessionStore,
    private readonly workspace: WorkspaceService,
    private readonly agents: AgentCatalog,
    private readonly directory: string,
    private readonly dataRoot: string,
    private readonly executingRoots: () => readonly string[],
  ) {}

  /** 由存储准入同步调用，阻止删除期间新增会话、项目或 Run 引用。 */
  assertAvailable(path: string): void {
    if ([...this.removing].some((root) => containsPath(root, path) || containsPath(path, root))) throw worktreeError('该工作树正在删除，请重新选择目录。')
  }

  /** 列表只读取 Git；非仓库项目返回可展示的禁用原因。 */
  async list(projectId: string): Promise<ProjectWorktrees> {
    const project = await this.project(projectId)
    const suggestedPath = this.defaultPath(project, 'worktree')
    try {
      return { supported: true, reason: null, suggestedPath, worktrees: await readGitWorktrees(project.directory) }
    } catch {
      return { supported: false, reason: '工作树管理需要可用的 Git 工作树根目录。', suggestedPath, worktrees: [] }
    }
  }

  /** 创建新分支和工作树；失败保留已有目录，不做强制清理或自动重放。 */
  async create(projectId: string, input: CreateProjectWorktreeInput): Promise<GitWorktree> {
    const project = await this.project(projectId)
    const repository = await worktreeRepository(project.directory)
    return withWorktreeRepository(repository, async () => {
      const root = input.worktreePath ? await resolveGitWorktree(project.directory, input.worktreePath) : project.directory
      this.assertAvailable(root)
      this.users.add(root)
      try {
        let commit: string
        try {
          const branch = (await runWorktreeGit(root, ['check-ref-format', '--branch', input.branch])).trim()
          if (branch !== input.branch || branch.startsWith('-')) throw new Error('branch')
          commit = (await runWorktreeGit(root, ['rev-parse', '--verify', '--end-of-options', `${input.startPoint ?? 'HEAD'}^{commit}`])).trim()
        } catch { throw worktreeError('分支名称或基准提交无效，请确认仓库已有提交。') }
        const target = input.targetPath ?? this.defaultPath(project, input.branch)
        const verify = async () => {
          const roots = await this.registeredRoots()
          roots.push(...(await readGitWorktrees(root)).map((item) => item.path))
          const canonical = await validateWorktreeTarget(target, roots, [repository, ...await this.protectedRoots(target)])
          const directory = await canonicalFuturePath(this.directory)
          if (containsPath(canonical, directory)) throw worktreeError('不能覆盖工作树存储根目录，请选择其下的独立目录。')
          this.assertAvailable(canonical)
          return canonical
        }
        const canonical = await verify()
        await mkdir(dirname(canonical), { recursive: true, mode: 0o700 })
        if (await verify() !== canonical) throw worktreeError('目标目录已变化，请重新选择。')
        try { await runWorktreeGit(root, ['worktree', 'add', '-b', input.branch, '--', canonical, commit]) } catch {
          throw worktreeError('创建失败，请检查分支重名、目录权限或 Git 状态；已有文件会保留，请刷新列表。')
        }
        const created = (await readGitWorktrees(root)).find((item) => item.path === canonical)
        if (!created) throw worktreeError('工作树已创建但无法刷新，请重新读取列表。')
        return created
      } finally { this.users.delete(root) }
    })
  }

  /** 预览包括全部 Agent 的会话、活动 Run、已注册目录与忽略文件，任何读取失败都不会允许删除。 */
  async preview(projectId: string, path: string): Promise<WorktreeRemovalPreview> {
    const project = await this.project(projectId)
    const canonical = await canonicalFuturePath(path)
    const entries = await readGitWorktrees(project.directory)
    const worktree = entries.find((item) => item.path === canonical)
    if (!worktree) throw worktreeError('该目录不在项目工作树列表中，请刷新。')
    const blockers: string[] = []
    if (worktree.isMain) blockers.push('主工作树不能删除。')
    if (worktree.locked) blockers.push('工作树已锁定，请先自行解锁。')
    if (!worktree.available || worktree.prunable) blockers.push('工作树不可用，请使用 Git 修复登记。')
    if (entries.some((item) => item.path !== canonical && containsPath(canonical, item.path))) blockers.push('目录包含其他已登记工作树。')
    if ((await this.registeredRoots()).some((item) => containsPath(canonical, item))) blockers.push('目录包含已登记的项目或 Agent 默认目录。')
    if ((await this.protectedRoots(canonical)).some((item) => containsPath(canonical, item) || containsPath(item, canonical)) ||
        containsPath(canonical, await canonicalFuturePath(this.directory))) blockers.push('目录包含应用运行数据或工作树存储根目录。')
    if ([...this.users].some((item) => containsPath(canonical, item))) blockers.push('工作树正在执行管理操作，请稍后重试。')
    const projects = await this.store.listProjects()
    const sessions: WorktreeRemovalPreview['sessions'] = []
    for (const session of await this.store.listSessions()) {
      // 显式路径或继承的项目目录均可能被后续执行使用，删除前一并保护。
      const roots = [session.workDirectory ?? projects.find((item) => item.id === session.projectId)?.directory]
      for (const selected of roots) {
        if (selected && containsPath(canonical, await canonicalFuturePath(selected))) {
          sessions.push({ sessionId: session.id, title: session.title ?? null })
          break
        }
      }
    }
    if (sessions.length) blockers.push('仍有会话使用此目录，请先切换工作位置或删除会话。')
    for (const root of this.executingRoots()) {
      const directory = await canonicalFuturePath(root)
      if (containsPath(canonical, directory) || containsPath(directory, canonical)) {
        blockers.push('仍有任务或尚未退出的执行器使用此目录。')
        break
      }
    }
    let ignoredPaths: string[] = []
    let signatures: string[] = []
    if (worktree.available && !worktree.prunable) {
      try {
        if (await runWorktreeGit(canonical, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])) blockers.push('存在未提交、冲突或未跟踪文件。')
        const files = await runWorktreeGit(canonical, ['ls-files', '--stage', '-z'])
        if (files.split('\0').some((item) => item.startsWith('160000 '))) blockers.push('包含子模块，请自行使用 Git 管理。')
        ignoredPaths = (await runWorktreeGit(canonical, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])).split('\0').filter(Boolean)
        signatures = await ignoredFileSignatures(canonical, ignoredPaths)
      } catch { blockers.push('无法完整检查本地文件，请处理后重试。') }
    }
    const revision = createHash('sha256').update(JSON.stringify({ worktree, blockers, sessions, ignoredPaths, signatures })).digest('hex')
    return { worktree, blockers, sessions, ignoredPaths: ignoredPaths.slice(0, 20), ignoredCount: ignoredPaths.length, revision }
  }

  /** 重新预览并核对修订后调用 Git remove；不强制删除，也不删除分支。 */
  async remove(projectId: string, input: RemoveProjectWorktreeInput): Promise<void> {
    const project = await this.project(projectId)
    await withWorktreeRepository(await worktreeRepository(project.directory), async () => {
      const path = await resolveGitWorktree(project.directory, input.path)
      this.assertAvailable(path)
      this.removing.add(path)
      try {
        const preview = await this.preview(projectId, path)
        if (preview.blockers.length) throw worktreeError(preview.blockers.join(' '))
        if (preview.revision !== input.revision) throw worktreeError('工作树状态已变化，请重新预览并确认。')
        if (preview.ignoredCount && !input.confirmIgnoredFiles) throw worktreeError('请确认忽略的本地文件也会被删除。')
        try { await runWorktreeGit(project.directory, ['worktree', 'remove', '--', path]) } catch {
          throw worktreeError('Git 拒绝删除，请刷新并处理本地状态；不会强制删除目录。')
        }
      } finally { this.removing.delete(path) }
    })
  }

  private async project(id: string): Promise<Project> {
    const project = await this.store.getProject(id)
    if (!project) throw Object.assign(new Error('Project not found'), { code: 'PROJECT_NOT_FOUND' })
    this.workspace.resolveWorkingDirectory(project.directory)
    return project
  }

  private defaultPath(project: Project, branch: string): string {
    return join(this.directory, worktreeDirectoryName(project.name, project.id.replace(/^project_/, '')), worktreeDirectoryName(branch, randomUUID()))
  }

  private async registeredRoots(): Promise<string[]> {
    const roots = [...(await this.store.listProjects()).flatMap((item) => [item.directory, ...(item.additionalDirectories ?? [])]),
      ...[...this.agents.values()].flatMap((item) => item.workspace ? [item.workspace] : [])]
    return Promise.all(roots.map(canonicalFuturePath))
  }

  /** 仅专用工作树子树可位于 dataRoot；符号链接不能把此例外转向其他宿主数据。 */
  private async protectedRoots(target: string): Promise<string[]> {
    const managed = await canonicalFuturePath(this.directory)
    const dataRoot = await canonicalFuturePath(this.dataRoot)
    const expected = join(dataRoot, 'worktrees')
    const canonical = await canonicalFuturePath(target)
    const excluded = await Promise.all(this.workspace.getExcludedRoots().map(canonicalFuturePath))
    return managed === expected && canonical !== managed && containsPath(managed, canonical)
      ? excluded.filter((item) => item !== dataRoot) : excluded
  }
}
