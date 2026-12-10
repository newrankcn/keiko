const TAB_PREVIEW_DELAY_MS = 2000

/** 页签信息只在连续停留满两秒后展示，开始另一个悬停时取消前一个计时。 */
export function createBrowserTabHover<T>(show: (target: T) => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const cancel = () => {
    clearTimeout(timer)
    timer = undefined
  }

  return {
    schedule(target: T) {
      cancel()
      timer = setTimeout(() => {
        timer = undefined
        show(target)
      }, TAB_PREVIEW_DELAY_MS)
    },
    cancel,
  }
}
