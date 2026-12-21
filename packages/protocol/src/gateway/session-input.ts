import type { SessionInputSnapshot, SubmitSessionInput } from '../domain/session-input.js'

/** Web 只提交可选收件引用，操作者和外部地址由 Gateway 确定。 */
export interface SubmitWebSessionInput extends SubmitSessionInput { targetInboxId?: string }

/** 编辑必须声明读取到的版本；附件/引用是完整替换清单。 */
export interface EditSessionInputRequest extends SubmitSessionInput { revision: number }
/** 引导只能指向调用时当前的本地 Run；版本避免认领已被编辑的正文。 */
export interface SteerSessionInputRequest { revision: number; runId: string }
/** 单项受理身份和最新快照；受理后即使立即送达也保留稳定身份。 */
export interface SessionInputResponse { inputRef: string; queue: SessionInputSnapshot }
