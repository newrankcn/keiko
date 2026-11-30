/** 视口模型由布局订阅并在移动端抽屉与常驻侧栏之间切换。 */
export function subscribeViewport(listener: () => void): () => void {
  window.addEventListener('resize', listener)
  return () => window.removeEventListener('resize', listener)
}
export const getViewportWidth = () => window.innerWidth
export const LEFT_SIDEBAR_MIN_WIDTH = 960
export const RIGHT_SIDEBAR_MIN_WIDTH = 1280
