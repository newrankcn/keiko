import type {
  AgentLocalSkillListResponse,
  GlobalSkillListResponse,
  SkillCatalogSnapshot,
  SkillDetailResponse,
  SkillDiscoveryContext,
  SkillInstallCommitInput,
  SkillInstallCommitResponse,
  SkillInstallStageResponse,
  SkillInstallTarget,
  SkillListResponse,
  SkillResourceDescription,
  SkillSource,
  SkillUploadInitResponse,
} from '../domain/skill.js'

/** Skill 发现与 Bundle 固化的宿主端口；Pi Runtime 不直接访问源目录。 */
export interface SkillCatalogPort {
  /** 查询显式上下文中的技能预览，不创建 Bundle；HTTP 层补充目录选择来源。 */
  list(context: SkillDiscoveryContext): Promise<SkillListResponse>
  /** 为不触发发现的控制命令生成显式空目录快照。 */
  emptySnapshot(): SkillCatalogSnapshot
  /** 为新 Run 完整发现并固化 Skill，workingDirectory 必须显式传入。 */
  prepare(
    context: SkillDiscoveryContext,
    options?: { requestedSkills?: readonly string[]; deadline?: string; signal?: AbortSignal },
  ): Promise<SkillCatalogSnapshot>
  /** 解析当前快照引用的 Bundle；校验失败时抛出 RUN_DEPENDENCY_CHANGED。 */
  resolve(snapshot: SkillCatalogSnapshot): Promise<readonly SkillResourceDescription[]>
  /** 读取当前快照中的入口正文，不能访问源目录或其他 Bundle。 */
  readEntry(snapshot: SkillCatalogSnapshot, name: string): Promise<{
    name: string
    source: SkillSource
    bundleId: string
    root: string
    content: string
  }>
  /** 判断目标是否属于任意已发布 Bundle，用于底层写保护。 */
  isPublishedBundlePath(target: string): boolean
}

/** Skill 安装、预检、详情与卸载管理端口；与运行期发现端口解耦。 */
export interface SkillManagementPort {
  /** 列出全局技能（~/.agents/skills 与只读 builtin）。 */
  listGlobal(): Promise<GlobalSkillListResponse>
  /** 列出指定 Agent 的本地专属技能（<dataRoot>/agents/<agentId>/skills）。 */
  listAgentLocal(agentId: string): Promise<AgentLocalSkillListResponse>
  /** 读取单个技能详情、文件清单与 SKILL.md 原文。 */
  getDetail(
    target: SkillInstallTarget,
    name: string,
    source?: Extract<SkillSource, 'agent' | 'user' | 'builtin'>,
  ): Promise<SkillDetailResponse>
  /** 卸载指定目标下的可写技能并同步清理锁记录；禁止删除 builtin。 */
  remove(target: SkillInstallTarget, name: string): Promise<void>
  /** 小文件单次上传并进入暂存预检。 */
  stageUploadedFile(fileName: string, bytes: Buffer, signal?: AbortSignal): Promise<SkillInstallStageResponse>
  /** 初始化大文件分片上传会话。 */
  initChunkedUpload(fileName: string, totalBytes: number): Promise<SkillUploadInitResponse>
  /** 写入单个分片。 */
  appendUploadChunk(uploadId: string, index: number, bytes: Buffer): Promise<{ receivedBytes: number }>
  /** 合并分片并执行安全解压与技能发现预检。 */
  completeChunkedUpload(uploadId: string, signal?: AbortSignal): Promise<SkillInstallStageResponse>
  /** 取消并清理未完成的分片上传会话。 */
  abortChunkedUpload(uploadId: string): Promise<void>
  /** 从公网 HTTP(S) 地址下载、解析并预检可用技能。 */
  stageFromHttp(url: string, signal?: AbortSignal): Promise<SkillInstallStageResponse>
  /** 提交预检结果，按 copy 模式原子落盘到选定目标并更新锁文件。 */
  commitStage(input: SkillInstallCommitInput, signal?: AbortSignal): Promise<SkillInstallCommitResponse>
  /** 放弃暂存预检并立即清理临时目录。 */
  discardStage(stageId: string): Promise<void>
}
