export { EXTENSION_API_VERSION as apiVersion, KeikoError, isKeikoError } from './common.js'
export type { JsonValue, JsonObject, JsonSchema, RequestOptions, IdempotentOptions, ListResult, Disposable,
  ExtensionPermission, OperationOutcome, KeikoErrorDetails } from './common.js'
export type * from './lifecycle.js'
export type * from './business.js'
export type * from './manifest.js'

// 仅导出扩展使用的类型，不把内部存储端口、宿主管理或传输工具作为公开开发接口。
export type { AccessMode, ToolEffect, Session, SessionKey, UpdateSessionInput, Run, RunHandle, RunQuestion,
  Approval, ApprovalDecision, QuestionAnswer, ResolveQuestionInput, ContentReference, CommandSpan,
  SessionInputSnapshot, SubmitSessionInput, SessionPlanDocument, SessionPlanSummary, ImageAttachment, ChatAttachment, ChatFileAttachment, FileAttachment, SessionFileQuery, SessionFilePage,
  Project, CreateProjectInput, UpdateProjectInput, GitWorktree, ProjectWorktrees, CreateProjectWorktreeInput,
  WorktreeRemovalPreview, RemoveProjectWorktreeInput, DeleteMemoryDocumentInput, McpToolDescriptor,
} from '../domain/index.js'
export type { AgentSummary, AgentConfigurationView, CreateAgentInput, UpdateAgentConfigurationInput,
  AgentInstructionsDocument, UpdateAgentInstructionsInput, AgentDeletionPreview, JobSummary,
  SessionListItem, SessionSummaryItem, SessionRouteResponse, SessionMessageView,
  ConversationSnapshot, ConversationRunView, ConversationBlock, ConversationToolView, SessionInputResponse, GitStatus, FileMentionList, FilePreview, SkillListResponse,
  CreateModelProviderInput, UpdateModelProviderInput, CreateModelConfigInput, UpdateModelConfigInput,
  ModelConfigView, DiscoveredModel, ModelThinkingDefaults,
  McpServerView, CreateMcpServerInput, UpdateMcpServerInput,
  MemoryInfo, MemoryDocument, MemoryDocumentSummary, WriteMemoryDocumentInput, MemoryMutationResult,
  RecallSearchInput, RecallSearchResult, RecallGetInput, MemoryFragment, HistoryFragment,
  HistorySearchInput, HistorySearchResult, HistoryGetInput, MemoryExplainInput, MemoryExplanation,
  MemoryRecallAudit, CreateCurationInput, ApplyCurationInput, CurationJobSummary, CurationPreview, CurationControlSummary,
  ChannelAccountSummary, WecomChannelConfiguration, UpdateWecomChannelConfigurationInput,
  UpdateWecomChannelCredentialInput, UpdateWecomChannelCredentialResult,
  TelemetryTracePage, TelemetrySpanPage, TelemetryEventPage,
} from '../gateway/index.js'
