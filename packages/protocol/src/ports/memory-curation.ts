import type { ApplyCurationInput, CreateCurationInput, CurationControlSummary, CurationGenerationInput, CurationGenerationResult, CurationJobSummary, CurationPreview } from '../domain/memory-curation.js'

/** 受限 Pi 生成器：一轮、无工具、完整响应；取消必须收口实际调用。 */
export interface MemoryCurationGenerator { generate(input: CurationGenerationInput, signal: AbortSignal): Promise<CurationGenerationResult> }
/** 显式管理整理任务；接受动作是独立授权，不能借原业务 Run 写入。 */
export interface MemoryCurationPort {
  create(agentId: string, input: CreateCurationInput): Promise<CurationJobSummary>
  list(agentId: string, before?: string, limit?: number): Promise<{ jobs: CurationJobSummary[]; nextCursor: string | null; control: CurationControlSummary }>
  preview(agentId: string, jobId: string): Promise<CurationPreview>
  apply(agentId: string, jobId: string, input: ApplyCurationInput): Promise<CurationPreview>
  cancel(agentId: string, jobId: string, expectedRevision: string): Promise<CurationJobSummary>
  discard(agentId: string, jobId: string, expectedRevision: string): Promise<CurationJobSummary>
  rebaseline(agentId: string): Promise<CurationControlSummary>
}
