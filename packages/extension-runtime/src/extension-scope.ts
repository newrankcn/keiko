/** 后台和浏览器共用的资源所有者；失效后禁止登记，单项失败不阻断后续释放。 */
export class ExtensionResourceScope {
  readonly controller = new AbortController()
  private valid = true
  private disposers: Array<() => void | Promise<void>> = []
  private disposal?: Promise<void>

  /** 清理句柄与宿主自动清理共用 once 状态。 */
  add(dispose: () => void | Promise<void>): () => Promise<void> {
    if (!this.valid) throw Object.assign(new Error('Extension 作用域已失效'), { code: 'EXTENSION_ACTIVATION_STALE' })
    let work: Promise<void> | undefined
    const once = () => work ??= Promise.resolve().then(dispose)
    this.disposers.push(once)
    return once
  }
  invalidate(): void { this.valid = false; this.controller.abort('extension-disposed') }
  /** 按登记的逆序等待物理清理完成；宿主在外层施加关闭预算。 */
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    this.invalidate()
    this.disposal = Promise.resolve().then(async () => {
      const failures: unknown[] = []
      for (const dispose of this.disposers.reverse()) {
        try { await dispose() } catch (error) { failures.push(error) }
      }
      this.disposers = []
      if (failures.length) throw new AggregateError(failures, 'Extension 资源未完整释放')
    })
    return this.disposal
  }
}
