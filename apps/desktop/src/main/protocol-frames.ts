import { StringDecoder } from 'node:string_decoder'

/** 桌面控制管道单帧最大字节数，防止异常输出撑爆主进程内存。 */
export const MAX_CONTROL_FRAME_BYTES = 64 * 1024

/**
 * 有界 JSON 行帧解析器，供 Electron Main 与 Gateway 子进程私有 stdio 通道共用。
 * 正确处理半包、粘包与 UTF-8 多字节边界，超限或非法 JSON 时立即抛出异常。
 */
export class JsonLineFrameParser<T = unknown> {
  private readonly decoder = new StringDecoder('utf8')
  private buffer = ''

  constructor(private readonly maxBytes = MAX_CONTROL_FRAME_BYTES) {}

  /** 追加字节分片并按行回调已解析的完整 JSON 对象。 */
  consume(chunk: Buffer | string, onFrame: (frame: T) => void): void {
    this.buffer += typeof chunk === 'string' ? chunk : this.decoder.write(chunk)
    if (Buffer.byteLength(this.buffer, 'utf8') > this.maxBytes) {
      this.buffer = ''
      throw new Error('桌面私有控制协议帧超过大小上限。')
    }
    let newlineIndex: number
    while ((newlineIndex = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newlineIndex)
      this.buffer = this.buffer.slice(newlineIndex + 1)
      if (!line.trim()) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        throw new Error('桌面私有控制协议收到非有效 JSON 帧。')
      }
      onFrame(parsed as T)
    }
  }

  /** 清空尚未完成的缓冲内容。 */
  reset(): void {
    this.buffer = ''
    this.decoder.end()
  }
}

/** 序列化单条 JSON 控制帧并以 LF 结尾。 */
export function encodeJsonLineFrame(payload: unknown): string {
  return `${JSON.stringify(payload)}\n`
}
