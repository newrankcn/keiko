import type { ThinkingLevel } from '@keiko/protocol/domain'

/** 工作台和模型设置共用的思考等级名称。 */
export const THINKING_LEVEL_LABELS: Record<ThinkingLevel, string> = {
  off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高',
}
