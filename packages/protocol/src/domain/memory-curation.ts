import type { HistoryBaseline } from './history.js'
import type { MemoryDocument, MemoryDocumentSummary } from './memory.js'

/** 整理任务不属于业务 Run；后台推导只能生成待审核候选。 */
export const CURATION_LIMITS = { jobs: 20, retentionDays: 7, controlBytes: 1024 * 1024, inputBytes: 64 * 1024, outputBytes: 32 * 1024, candidates: 5, timeoutMs: 60_000, automaticDailyCalls: 3 } as const
export type CurationStatus = 'queued' | 'generating' | 'ready' | 'no_changes' | 'failed' | 'cancelled' | 'interrupted' | 'stale'
export type CandidateStatus = 'pending' | 'applying' | 'applied' | 'satisfied' | 'discarded' | 'conflict' | 'unknown'
export interface CreateCurationInput {
  requestId: string
  mode: 'record' | 'refine' | 'forget'
  sessionId?: string
  from?: string
  to?: string
  query?: string
  paths?: string[]
}
export interface CurationSource { sourceRef: string; createdAt: string; role: 'user' | 'assistant' }
export interface CurationCandidate {
  index: number
  path: string
  action: 'write' | 'delete'
  expectedRevision: string | null
  revision: string | null
  reason: string
  references: string[]
  status: CandidateStatus
  errorCode?: string
}
export interface CurationJob {
  version: 1
  id: string
  agentId: string
  requestId: string
  requestDigest: string
  input: CreateCurationInput
  automatic: boolean
  createdAt: string
  updatedAt: string
  expiresAt: string
  timeZone: string
  status: CurationStatus
  baselineFingerprint: string
  modelId: string
  modelConfigFingerprint: string
  inputDocuments: Array<{ path: string; revision: string | null }>
  sources: CurationSource[]
  coverage: { messages: number; bytes: number; incomplete: boolean; excluded: number }
  candidates: CurationCandidate[]
  /** 计量不可得时为 null，不伪造零用量。 */
  usage: { input: number; output: number } | null
  errorCode?: string
  revision: string
  automaticThrough?: Record<string, string>
}
export interface CurationJobSummary extends Omit<CurationJob, 'sources' | 'inputDocuments' | 'input'> {}
export interface CurationPreview {
  job: CurationJob
  candidates: Array<{ candidate: CurationCandidate; before: string; after: string }>
}
export interface ApplyCurationInput { expectedRevision: string; indices: number[] }
export interface CurationControl {
  version: 1
  agentId: string
  state: 'ready' | 'needs_rebaseline' | 'paused'
  reason?: string
  baseline: HistoryBaseline
  baselineFingerprint: string
  consumed: Record<string, string>
  files: Record<string, string>
  callsDate: string
  dailyCalls: number
  lastAutomaticAt: string | null
  lastSkippedMessages?: number
}
export interface CurationControlSummary {
  initialized: boolean
  state: 'ready' | 'needs_rebaseline' | 'paused' | 'uninitialized'
  reason?: string
  dailyCalls: number
  lastAutomaticAt: string | null
  lastSkippedMessages?: number
}
export interface CurationGenerationInput {
  mode: CreateCurationInput['mode']
  query?: string
  modelId: string
  modelConfigFingerprint: string
  timeZone: string
  documents: MemoryDocument[]
  targets: string[]
  sources: Array<CurationSource & { content: string }>
  incomplete: boolean
}
export interface CurationGenerationResult {
  changes: Array<{ path: string; action: 'write' | 'delete'; content: string; reason: string; references: string[] }>
  usage: CurationJob['usage']
}

/** 生成输入和文件摘要用于检查，不构成第二份持久化记忆事实源。 */
export type CurationFileSnapshot = readonly MemoryDocumentSummary[]
