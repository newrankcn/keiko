import type { ChannelInboundRecord } from '@keiko/protocol'

/** 前置拒绝与 Run 终态复用图片提示；不回显媒体来源或下载异常正文。 */
export function channelImageFailureText(code?: string | null): string | undefined {
  switch (code) {
    case 'MODEL_IMAGE_UNSUPPORTED': return '当前模型不支持图片，请发送纯文字，或切换到支持视觉的模型后重试。'
    case 'ATTACHMENT_INVALID': return '图片格式或内容无效，请重新发送 PNG、JPEG 或 WebP 静态图片。'
    case 'ATTACHMENT_NOT_FOUND': return '图片不可用，请重新发送。'
    case 'ATTACHMENT_TOO_LARGE': return '单张图片不能超过 10 MiB，请缩小后重试。'
    case 'ATTACHMENT_LIMIT_EXCEEDED': return '每条消息最多 4 张图片，合计不超过 20 MiB，请分开发送。'
    case 'CHANNEL_IMAGE_CONTROL_UNSUPPORTED': return '独立指令不能附带图片，请分开发送。'
    case 'CHANNEL_IMAGE_BUSY': return '正在接收较多图片，请稍后重试。'
    case 'CHANNEL_IMAGE_DOWNLOAD_FAILED': return '图片下载失败或链接已过期，请重新发送整条消息。'
    case 'CHANNEL_IMAGE_PREPARATION_FAILED':
    case 'CHANNEL_IMAGE_PREPARATION_INTERRUPTED': return '图片接收未完成，请重新发送整条消息。'
    default: return undefined
  }
}

/** 按首次处理结果生成当前版本回执，不保存文案快照；共享会话重置明确影响范围。 */
export function noRunMessage(record: ChannelInboundRecord, outcomeCode = record.resultCode): string {
  const imageFailure = channelImageFailureText(outcomeCode)
  if (imageFailure) return imageFailure
  if (outcomeCode === 'CHANNEL_MESSAGE_UNSUPPORTED') {
    return '当前消息类型暂不支持，请发送文字、图片或语音。'
  }
  if (outcomeCode === 'CHANNEL_INPUT_TOO_LARGE') return '消息内容过长，请缩短后重试。'
  if (outcomeCode === 'CHANNEL_QUEUE_FULL') return '当前任务较多，请稍后重试。'
  if (outcomeCode === 'CHANNEL_NEW_SESSION_CREATED') {
    return record.dmScope === 'main'
      ? '已重置共享私聊会话。所有共享入口的后续新消息将使用新上下文，旧历史仍保留。'
      : '已开启新会话。'
  }
  if (outcomeCode === 'CHANNEL_RUN_STOP_REQUESTED') return '已请求停止当前任务。'
  if (outcomeCode === 'CHANNEL_NO_ACTIVE_RUN') return '当前没有正在运行的任务。'
  if (outcomeCode === 'CHANNEL_RUN_CONTROL_FORBIDDEN') return '只能停止由当前发送者发起的任务。'
  if (outcomeCode === 'CHANNEL_ROUTE_INVALID') return '任务未能恢复，请重新发送。'
  if (outcomeCode === 'MODEL_NOT_FOUND') {
    return `当前智能体（${record.agentId}）未配置可用模型（尚未分配默认模型，或所选模型不存在、未启用）。请在控制台“设置 → 智能体管理”为其分配已启用的模型后重试。`
  }
  return '任务暂时无法启动，请稍后重试或在控制台查看状态。'
}
