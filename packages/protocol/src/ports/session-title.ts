/** 当前进程的标题生成候选；只读取首次实际输入及触发 Run 的模型快照。 */
export interface SessionTitleJob {
  sessionId: string
  /** 生成结果仅可替换此兜底标题，防止覆盖后来修改。 */
  expectedTitle: string
  input: string
  modelId: string
  modelConfigFingerprint: string
}

/** 独立无工具模型调用；中止时必须释放内存会话。 */
export interface SessionTitleGenerator {
  generate(job: SessionTitleJob, signal: AbortSignal): Promise<string>
}

/** 宿主内存命名队列；失败或停机不补做，手动改名取消当前候选。 */
export interface SessionTitleStore {
  /** 读取下一个有效候选，完成前由串行 Worker 独占处理。 */
  getSessionTitleJob(): Promise<SessionTitleJob | null>
  /** 消费候选并条件保存结果；null 仅丢弃任务，保留兜底标题。 */
  finishSessionTitle(job: SessionTitleJob, title: string | null): Promise<void>
}
