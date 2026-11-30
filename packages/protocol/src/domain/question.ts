/** Web 对话提问工具的稳定身份；每次执行按当前来源与策略装配。 */
export const QUESTION_TOOL_NAME = 'question'
export const QUESTION_TOOL_VERSION = 'question-v1'
export const QUESTION_LIMITS = { questions: 4, options: 8, promptLength: 1000, labelLength: 120, descriptionLength: 300, textLength: 4000, answerBytes: 24 * 1024 } as const

/** 选项标识只在所属题目内有效，答案不得提交显示文本代替 ID。 */
export interface QuestionOption { id: string; label: string; description?: string }

/** 每题均允许文字回答；单选、多选的候选仅用于帮助用户表达意图。 */
export interface QuestionItem {
  id: string
  prompt: string
  type: 'single' | 'multiple' | 'text'
  options?: readonly QuestionOption[]
}

/** 用户可仅选择、仅填写文字，或同时选择并补充说明。 */
export interface QuestionAnswer {
  questionId: string
  selectedOptionIds: readonly string[]
  text: string
}

/** 同一个工具调用的问题组及用户提交事实；回答不改写 Run.input。 */
export interface RunQuestion {
  id: string
  runId: string
  toolCallId: string
  questions: readonly QuestionItem[]
  status: 'pending' | 'answered' | 'skipped' | 'cancelled' | 'expired'
  answers: readonly QuestionAnswer[] | null
  createdAt: string
  resolvedAt: string | null
}

/** HTTP 回答按整组原子提交，跳过不携带答案。 */
export type ResolveQuestionInput = { action: 'answer'; answers: readonly QuestionAnswer[] } | { action: 'skip' }

/** 同时供模型声明和运行期校验使用的问题参数 Schema。 */
export const QUESTION_PARAMETERS = {
  type: 'object', additionalProperties: false, required: ['questions'], properties: {
    questions: { type: 'array', minItems: 1, maxItems: QUESTION_LIMITS.questions, items: {
      type: 'object', additionalProperties: false, required: ['id', 'prompt', 'type'], properties: {
        id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
        prompt: { type: 'string', minLength: 1, maxLength: QUESTION_LIMITS.promptLength },
        type: { type: 'string', enum: ['single', 'multiple', 'text'] },
        options: { type: 'array', minItems: 1, maxItems: QUESTION_LIMITS.options, items: {
          type: 'object', additionalProperties: false, required: ['id', 'label'], properties: {
            id: { type: 'string', pattern: '^[a-zA-Z0-9_-]{1,64}$' },
            label: { type: 'string', minLength: 1, maxLength: QUESTION_LIMITS.labelLength },
            description: { type: 'string', maxLength: QUESTION_LIMITS.descriptionLength },
          },
        } },
      },
    } },
  },
} as const

/** 在宿主准入前规范化问题并检查跨字段约束；非法参数拒绝而非补造选项。 */
export function parseQuestionItems(input: unknown): readonly QuestionItem[] {
  const root = object(input)
  const items = root.questions
  if (Object.keys(root).some((key) => key !== 'questions') || !Array.isArray(items) || !items.length || items.length > QUESTION_LIMITS.questions) throw invalid('问题组必须包含 1–4 道题')
  const seen = new Set<string>()
  return items.map((value) => {
    const item = object(value)
    if (Object.keys(item).some((key) => !['id', 'prompt', 'type', 'options'].includes(key))) throw invalid('未知的问题字段')
    const id = identifier(item.id)
    if (seen.has(id)) throw invalid('题目 ID 重复')
    seen.add(id)
    const prompt = nonEmpty(item.prompt, QUESTION_LIMITS.promptLength)
    if (item.type !== 'single' && item.type !== 'multiple' && item.type !== 'text') throw invalid('未知的题型')
    if (item.type === 'text') {
      if (item.options !== undefined) throw invalid('文字题不能带候选项')
      return { id, prompt, type: item.type }
    }
    if (!Array.isArray(item.options) || !item.options.length || item.options.length > QUESTION_LIMITS.options) throw invalid('选项题必须包含 1–8 个候选项')
    const optionIds = new Set<string>()
    const options = item.options.map((value) => {
      const option = object(value)
      if (Object.keys(option).some((key) => !['id', 'label', 'description'].includes(key))) throw invalid('未知的候选字段')
      const id = identifier(option.id)
      if (optionIds.has(id)) throw invalid('候选 ID 重复')
      optionIds.add(id)
      const label = nonEmpty(option.label, QUESTION_LIMITS.labelLength)
      if (option.description !== undefined && (typeof option.description !== 'string' || option.description.length > QUESTION_LIMITS.descriptionLength)) throw invalid('候选说明过长')
      return { id, label, ...(typeof option.description === 'string' ? { description: option.description } : {}) }
    })
    return { id, prompt, type: item.type, options }
  })
}

/** 验证完整答复并按原题和原选项顺序规范化，确保相同答案重试幂等。 */
export function parseQuestionResolution(question: RunQuestion, input: unknown): ResolveQuestionInput {
  const root = object(input)
  if (root.action === 'skip' && Object.keys(root).length === 1) return { action: 'skip' }
  if (root.action !== 'answer' || Object.keys(root).some((key) => key !== 'action' && key !== 'answers') || !Array.isArray(root.answers) || root.answers.length !== question.questions.length) throw invalid('请完整提交本组答案')
  const answers = new Map<string, QuestionAnswer>()
  for (const value of root.answers) {
    const answer = object(value)
    if (Object.keys(answer).some((key) => !['questionId', 'selectedOptionIds', 'text'].includes(key)) || typeof answer.questionId !== 'string' || typeof answer.text !== 'string' || answer.text.length > QUESTION_LIMITS.textLength || !Array.isArray(answer.selectedOptionIds)) throw invalid('答案格式或长度无效')
    const item = question.questions.find((item) => item.id === answer.questionId)
    if (!item || answers.has(item.id)) throw invalid('题目不存在或重复')
    const selected = answer.selectedOptionIds
    if (selected.some((id) => typeof id !== 'string' || !item.options?.some((option) => option.id === id)) || new Set(selected).size !== selected.length || (item.type !== 'multiple' && selected.length > (item.type === 'text' ? 0 : 1))) throw invalid('候选选择无效')
    const text = answer.text
    if (!selected.length && !text.trim()) throw invalid('请选择候选或填写答案')
    answers.set(item.id, { questionId: item.id, selectedOptionIds: (item.options ?? []).filter((option) => selected.includes(option.id)).map((option) => option.id), text })
  }
  const result: ResolveQuestionInput = { action: 'answer', answers: question.questions.map((item) => answers.get(item.id)!) }
  if (new TextEncoder().encode(JSON.stringify(result)).byteLength > QUESTION_LIMITS.answerBytes) throw invalid('整组答案超过字节上限')
  return result
}

/** 模型消费的完整结果，保留用户原始文字和已提交选择的语义，跳过也明确返回。 */
export function questionResultOutput(question: RunQuestion): string {
  return JSON.stringify({ status: question.status, answers: question.answers?.map((answer) => {
    const item = question.questions.find((item) => item.id === answer.questionId)!
    return { ...answer, selectedOptions: (item.options ?? []).filter((option) => answer.selectedOptionIds.includes(option.id)).map(({ id, label }) => ({ id, label })) }
  }) ?? [] })
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('参数必须为对象')
  return value as Record<string, unknown>
}
function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) throw invalid('ID 必须为 1–64 位字母、数字、下划线或连字符')
  return value
}
function nonEmpty(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) throw invalid('问题或选项文字为空或过长')
  return value
}
function invalid(message: string): Error & { code: string } { return Object.assign(new Error(message), { code: 'INVALID_ARGUMENTS' }) }
