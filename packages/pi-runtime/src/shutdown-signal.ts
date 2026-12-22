/** 停机软排空或进程退出引起的内部挂起哨兵标识；用于防止将正常停机误记为工具取消或失败。 */
export const RUN_SHUTDOWN_SUSPENDED_CODE = 'RUN_SHUTDOWN_SUSPENDED'

/**
 * 表示当前工具等待、分发或模型请求因服务优雅停机/更新排空而被挂起。
 * 调用方捕获后不得写入 TOOL_CANCELLED 或覆盖 waiting_approval / waiting_input 持久化事实。
 */
export class RunShutdownSuspendedError extends Error {
  readonly code = RUN_SHUTDOWN_SUSPENDED_CODE
  readonly phase: 'waiting_approval' | 'waiting_input' | 'tool_dispatch' | 'read_tool' | 'model_dispatch'

  constructor(phase: RunShutdownSuspendedError['phase']) {
    super(`${RUN_SHUTDOWN_SUSPENDED_CODE}: suspended during shutdown (${phase})`)
    this.name = 'RunShutdownSuspendedError'
    this.phase = phase
  }
}

/** 判断异常是否属于进程停机或安全检查点排空产生的内部挂起哨兵。 */
export function isRunShutdownSuspendedError(error: unknown): error is RunShutdownSuspendedError {
  return error instanceof RunShutdownSuspendedError ||
    (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === RUN_SHUTDOWN_SUSPENDED_CODE)
}
