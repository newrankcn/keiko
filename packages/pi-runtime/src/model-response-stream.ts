import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai'
import { AssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'

/** 完整响应没有正文和工具调用时转为可重试错误；流异常与取消保持原语义。 */
export class RetryableModelResponseStream extends AssistantMessageEventStream {
  constructor(private readonly source: AssistantMessageEventStream, private readonly retryable = true) { super() }

  override async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
    for await (const event of this.source) {
      if (event.type !== 'done') {
        yield event
        continue
      }
      const message = normalizeEmptyResponse(event.message, this.retryable)
      yield message === event.message ? event : { type: 'error', reason: 'error', error: message }
    }
  }

  override async result(): Promise<AssistantMessage> {
    return normalizeEmptyResponse(await this.source.result(), this.retryable)
  }
}

/** 只检查成功结束的完整响应，保留模型元数据与用量供诊断。 */
function normalizeEmptyResponse(message: AssistantMessage, retryable: boolean): AssistantMessage {
  if ((message.stopReason !== 'stop' && message.stopReason !== 'length' && message.stopReason !== 'toolUse') ||
      message.content.some((item) => item.type === 'toolCall' || item.type === 'text' && item.text.trim().length > 0)) {
    return message
  }
  return {
    ...message,
    stopReason: 'error',
    // Pi 1.2 按错误文本识别瞬时失败；使用其支持的重试提示，沿用 SDK 的预算与退避。
    errorMessage: retryable ? 'MODEL_EMPTY_RESPONSE: 模型未返回可用正文。Please retry your request.'
      : 'MODEL_EMPTY_RESPONSE: Orca 未返回可用正文，可能已计费，请核对后再试。',
  }
}
