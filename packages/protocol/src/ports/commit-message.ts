/** 一次提交信息生成请求；evidence 是宿主采集的有界 Git 数据，对模型而言是不可信资料。 */
export interface CommitMessageGenerationInput {
  modelId: string
  evidence: string
}

/**
 * 独立无工具的单轮模型调用，只返回规范化后的 Conventional Commit 提交信息。
 * 中止或超时必须释放内存会话；失败抛出带稳定 code 的错误，不以其他文本替代模型输出。
 */
export interface CommitMessageGenerator {
  generate(input: CommitMessageGenerationInput, signal: AbortSignal): Promise<string>
}
