/**
 * 构造尚未返回应用时的启动错误；保留原错误码及部分资源的关闭入口。
 * 调用方必须等待 cleanup 成功，失败时保留本对象以便重试，不能据此直接退出进程。
 */
export class GatewayInitializationError extends Error {
  readonly code?: string
  private cleanupPromise?: Promise<void>

  constructor(cause: unknown, private readonly releaseResources: () => Promise<void>) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'GatewayInitializationError'
    const code = (cause as { code?: unknown } | null)?.code
    if (typeof code === 'string') this.code = code
  }

  /** 合并并发清理；只在失败后允许后续请求重试，不丢失部分装配的资源引用。 */
  cleanup(): Promise<void> {
    return this.cleanupPromise ??= Promise.resolve().then(this.releaseResources).catch((error: unknown) => {
      this.cleanupPromise = undefined
      throw error
    })
  }
}
