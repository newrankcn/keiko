/** 单 Gateway 的短时存储准入门禁；MCP 配置写入在门禁内，模型、网络及 文件清理不在此执行。 */
export class StorageCoordinator {
  private tail: Promise<void> = Promise.resolve()
  private admissionFailure: Error | null = null
  private updateAdmission: () => void = () => undefined

  /** 宿主安装可恢复的更新门禁；读取与已有执行收尾不经过此检查。 */
  installUpdateAdmission(assert: () => void): void { this.updateAdmission = assert }

  /** 无法恢复跨文件提交一致性时阻断后续准入，等待进程重启修复。 */
  failClosed(error: Error): void {
    this.admissionFailure ??= error
  }

  /** 新执行与 MCP 配置/分发准入复核；已有任务的取消、终态保存和读取仍可收口。 */
  assertAdmissionHealthy(): void {
    if (this.admissionFailure) throw this.admissionFailure
    this.updateAdmission()
  }

  /** 按进入顺序串行执行跨库意图与本地短事务，异常也会释放后继调用。 */
  async withAdmission<T>(operation: () => Promise<T>): Promise<T> {
    const preceding = this.tail
    let release!: () => void
    this.tail = new Promise<void>((resolve) => { release = resolve })
    await preceding
    try {
      return await operation()
    } finally {
      release()
    }
  }
}
