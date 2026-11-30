import type { HistoryStoragePort, MemoryRecallAudit, SessionStore } from '@keiko/protocol'
import { MEMORY_TOOL_NAMES } from '@keiko/protocol'
import { documentError } from './agent-document-files.js'
import { decodeReference } from './agent-history-service.js'

/** 只从既有工具事实投影范围/命中/实际读取；不取旧结果正文补失效来源。 */
export async function readMemoryRecallAudit(store: SessionStore & HistoryStoragePort, agentId: string, runId: string): Promise<MemoryRecallAudit> {
  const run = await store.getRun(runId)
  if (!run || run.agentId !== agentId) throw unavailable()
  const session = await store.getSession(run.sessionId)
  if (!session || session.agentId !== agentId || session.expiresAt && Date.parse(session.expiresAt) <= Date.now()) throw unavailable()
  const result: MemoryRecallAudit = { runId, calls: [], answerReferences: [], incomplete: false }
  const reads = new Set<string>()
  for (const invocation of await store.listToolInvocationsByRun(runId)) {
    if (!MEMORY_TOOL_NAMES.includes(invocation.name as typeof MEMORY_TOOL_NAMES[number])) continue
    if (result.calls.length >= 50) { result.incomplete = true; break }
    const args = parse(invocation.arguments), output = parse(invocation.result?.output)
    const call: MemoryRecallAudit['calls'][number] = { toolCallId: invocation.toolCallId, name: invocation.name, status: invocation.status,
      range: run.execution.origin.kind !== 'local' ? '同 Agent、同可信 runtimeKey' : '所属 Agent', hits: [], reads: [] }
    if (typeof args.query === 'string') call.query = args.query.slice(0, 512)
    if (invocation.status === 'succeeded') {
      if (Array.isArray(output.matches)) for (const match of output.matches.slice(0, 10)) {
        const item = match as Record<string, unknown>
        const ref = readableReference(item.sourceRef, agentId) ?? (typeof item.path === 'string' ? `${item.path}:${item.line}` : null)
        if (ref) call.hits.push(ref)
      }
      if (output.scanned) call.coverage = { files: output.scanned, history: output.history }
      if (invocation.name === 'memory_get' || invocation.name === 'memory_explain') {
        const ref = readableReference(output.sourceRef, agentId) ?? (typeof output.path === 'string' ? `${output.path}:${output.startLine ?? args.startLine ?? 1}` : null)
        if (ref) { call.reads.push(ref); reads.add(ref) }
      }
    }
    if (invocation.result?.isTruncated) result.incomplete = true
    if (invocation.result?.errorCode) call.errorCode = invocation.result.errorCode
    result.calls.push(call)
  }
  // 正式助手消息也只读取有界批次；未终结 Run 的回答尚不作为历史证据。
  const messages = await store.historyMessages({ sessionId: run.sessionId, limit: 200, maxBytes: 64 * 1024 })
  for (const message of messages) {
    if (message.runId !== runId || message.role !== 'assistant' || !message.content) continue
    for (const ref of message.content.match(/keiko-history:v1:[\w-]+|(?:MEMORY\.md|memory\/[\w./ -]+\.md):\d+/g) ?? []) {
      if (ref.startsWith('keiko-history:') && !readableReference(ref, agentId)) continue
      if (!result.answerReferences.some((entry) => entry.reference === ref)) result.answerReferences.push({ reference: ref, read: reads.has(ref) })
      if (result.answerReferences.length >= 20) { result.incomplete = true; break }
    }
  }
  if (messages.length === 200 || messages.some((message) => message.deferred)) result.incomplete = true
  while (Buffer.byteLength(JSON.stringify(result), 'utf8') > 16 * 1024 && result.calls.length) { result.calls.pop(); result.incomplete = true }
  while (Buffer.byteLength(JSON.stringify(result), 'utf8') > 16 * 1024 && result.answerReferences.length) { result.answerReferences.pop(); result.incomplete = true }
  const current = await store.getRun(runId)
  const live = await store.getSession(run.sessionId)
  if (!current || current.agentId !== agentId || !live || live.expiresAt && Date.parse(live.expiresAt) <= Date.now()) throw unavailable()
  return result
}
function parse(value?: string): Record<string, unknown> {
  if (!value || Buffer.byteLength(value, 'utf8') > 64 * 1024) return {}
  try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {} } catch { return {} }
}
function readableReference(value: unknown, agentId: string): string | null { try { return typeof value === 'string' && decodeReference(value).agentId === agentId ? value : null } catch { return null } }
function unavailable(): Error { return documentError('HISTORY_SOURCE_UNAVAILABLE', '执行事实当前不可读取') }
