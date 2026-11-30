import { ExportResultCode, type ExportResult } from '@opentelemetry/core'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace'
import type { ExtensionIpcChannel } from '@keiko/extension-runtime'
import type { TelemetrySpan } from '@keiko/protocol'
import { snapshot } from './snapshot.js'

/** 扩展结束观察逐帧发送并等待 IPC 背压；不另设重试或待写队列。 */
export class IpcSpanExporter implements SpanExporter {
  constructor(private readonly channel: Pick<ExtensionIpcChannel, 'postTelemetry'>) {}
  export(spans: ReadableSpan[], callback: (result: ExportResult) => void): void {
    void this.send(spans).then(() => callback({ code: ExportResultCode.SUCCESS }), () => callback({ code: ExportResultCode.FAILED }))
  }
  private async send(spans: readonly ReadableSpan[]): Promise<void> {
    let frame: TelemetrySpan[] = [], bytes = 0
    for (const source of spans) {
      const value = snapshot(source), size = Buffer.byteLength(JSON.stringify(value))
      if (frame.length && bytes + size > 256 * 1024) { await this.channel.postTelemetry(frame); frame = []; bytes = 0 }
      frame.push(value); bytes += size
    }
    if (frame.length) await this.channel.postTelemetry(frame)
  }
  async shutdown(): Promise<void> { /* 通道由原扩展宿主生命周期关闭。 */ }
}
