import { isSessionPlanId } from '@keiko/protocol/domain'

/** 只接受宿主返回的相对计划链接；会话归属由打开链接的对话再次核对。 */
export function parseSessionPlanLink(href: string): { sessionId: string; planId: string } | null {
  const match = /^\/v1\/sessions\/([^/]+)\/plans\/([^/?#]+)$/.exec(href.trim())
  if (!match) return null
  try {
    const sessionId = decodeURIComponent(match[1])
    const planId = decodeURIComponent(match[2])
    return /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(sessionId) && isSessionPlanId(planId) ? { sessionId, planId } : null
  } catch { return null }
}
