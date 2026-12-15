import type { BrowserStateView } from '@keiko/protocol/gateway'

/** 只在共享浏览器已启动、无人控制且原页面仍可操作时申请普通租约。 */
export async function startAndTakeOverBrowser(
  open: () => Promise<BrowserStateView>,
  canTakeOver: () => boolean,
  takeOver: (force: boolean) => Promise<void>,
): Promise<void> {
  if (!canTakeOver()) return
  const state = await open()
  if (state.status === 'running' && state.restrictions === 'verified' && state.owner.kind === 'idle' && canTakeOver()) {
    await takeOver(false)
  }
}
