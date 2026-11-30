import { ExportResultCode, type ExportResult } from '@opentelemetry/core'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace'
import type { TelemetrySpan } from '@keiko/protocol'
import type { TelemetryStorageClient } from './storage-client.js'
import { snapshot } from './snapshot.js'

/** 标准 SDK Exporter；一次事务确认后才报告成功，不叠加缓冲或自动重试。 */
export class LocalSpanExporter implements SpanExporter {
  constructor(private readonly store: Pick<TelemetryStorageClient, 'request'>) {}
  export(spans: ReadableSpan[], callback: (result: ExportResult) => void): void {
    let batch: TelemetrySpan[]
    try { batch = spans.map((span) => snapshot(span)) }
    catch { callback({ code: ExportResultCode.FAILED }); return }
    void this.store.request('write', batch).then(() => callback({ code: ExportResultCode.SUCCESS }),
      () => callback({ code: ExportResultCode.FAILED }))
  }
  async shutdown(): Promise<void> { /* Worker 由 KeikoApp 所有的观测服务在 flush 后关闭。 */ }
}
