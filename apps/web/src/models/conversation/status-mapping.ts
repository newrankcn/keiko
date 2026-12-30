import type { RunStatus } from '@keiko/protocol/domain'

/**
 * 运行状态视图元数据契约
 */
export interface RunStatusMeta {
  /** 状态标识 */
  status: RunStatus | 'idle'
  /** 界面中文展示文案 */
  label: string
  /** 状态对应的视觉语义类别 */
  variant: 'default' | 'secondary' | 'outline' | 'destructive' | 'warning' | 'success'
  /** 推荐的后续交互操作描述 */
  primaryActionHint: string
  /** 是否允许中止 */
  canCancel: boolean
  /** 是否允许恢复 */
  canResume: boolean
}

/**
 * Run 状态集中视图映射字典
 *
 * 严格对齐规格第 6.4 节：中文状态优先，避免重复冗余说明。
 */
export const RUN_STATUS_MAP: Record<RunStatus | 'idle', RunStatusMeta> = {
  idle: {
    status: 'idle',
    label: '空闲',
    variant: 'outline',
    primaryActionHint: '输入任务',
    canCancel: false,
    canResume: false,
  },
  pending: {
    status: 'pending',
    label: '准备中',
    variant: 'default',
    primaryActionHint: '中止',
    canCancel: true,
    canResume: false,
  },
  running: {
    status: 'running',
    label: '执行中',
    variant: 'default',
    primaryActionHint: '中止',
    canCancel: true,
    canResume: false,
  },
  waiting_approval: {
    status: 'waiting_approval',
    label: '待审批',
    variant: 'warning',
    primaryActionHint: '批准 / 拒绝 / 中止',
    canCancel: true,
    canResume: false,
  },
  waiting_input: {
    status: 'waiting_input', label: '等待回答', variant: 'default',
    primaryActionHint: '回答问题 / 跳过 / 中止', canCancel: true, canResume: false,
  },
  cancelling: {
    status: 'cancelling',
    label: '停止中',
    variant: 'warning',
    primaryActionHint: '等待收口',
    canCancel: false,
    canResume: false,
  },
  interrupted: {
    status: 'interrupted',
    label: '已中断',
    variant: 'warning',
    primaryActionHint: '恢复执行',
    canCancel: false,
    canResume: true,
  },
  completed: {
    status: 'completed',
    label: '已完成',
    variant: 'success',
    primaryActionHint: '输入下一任务',
    canCancel: false,
    canResume: false,
  },
  failed: {
    status: 'failed',
    label: '执行失败',
    variant: 'destructive',
    primaryActionHint: '查看原因',
    canCancel: false,
    canResume: false,
  },
  cancelled: {
    status: 'cancelled',
    label: '已取消',
    variant: 'outline',
    primaryActionHint: '输入下一任务',
    canCancel: false,
    canResume: false,
  },
}

/**
 * 工具调用状态视图元数据
 */
export interface ToolStatusMeta {
  status: 'pending' | 'running' | 'waiting_approval' | 'waiting_input' | 'completed' | 'failed' | 'unknown'
  label: string
  variant: 'default' | 'secondary' | 'outline' | 'destructive' | 'warning' | 'success'
}

/**
 * 工具执行状态视图映射字典
 */
export const TOOL_STATUS_MAP: Record<
  'pending' | 'running' | 'waiting_approval' | 'waiting_input' | 'completed' | 'failed' | 'unknown',
  ToolStatusMeta
> = {
  pending: { status: 'pending', label: '准备中', variant: 'secondary' },
  unknown: { status: 'unknown', label: '结果未知', variant: 'warning' },
  running: {
    status: 'running',
    label: '执行中',
    variant: 'default',
  },
  waiting_approval: {
    status: 'waiting_approval',
    label: '待审批',
    variant: 'warning',
  },
  waiting_input: { status: 'waiting_input', label: '等待回答', variant: 'default' },
  completed: {
    status: 'completed',
    label: '已完成',
    variant: 'success',
  },
  failed: {
    status: 'failed',
    label: '失败',
    variant: 'destructive',
  },
}

/**
 * 常用已知工具的面向用户语义名称字典
 */
export const TOOL_SEMANTIC_NAMES: Record<string, string> = {
  codemode: '执行工具脚本',
  sandbox_python: '沙盒 Python 分析',
  sandbox_files: '查看沙盒文件',
  read: '读取文件',
  bash: '执行 Bash 命令',
  powershell: '执行 PowerShell 命令',
  edit: '编辑文件',
  write: '写入文件',
  grep: '搜索文件内容',
  find: '查找文件',
  ls: '列出目录',
  websearch: '搜索网页',
  webfetch: '读取网页',
}

/**
 * 获取工具的中文语义名称
 *
 * @param toolName 原始工具名称（如 read）
 * @returns 面向用户的语义动作名称，未匹配时回退为原始工具名
 */
export function getToolDisplayName(toolName: string): string {
  return TOOL_SEMANTIC_NAMES[toolName] || toolName
}

/**
 * 稳定错误码解析
 *
 * @param errorCode 服务端错误码或错误原因描述
 * @returns 面向用户的精确说明和可靠性安全警告
 */
export function formatErrorCode(errorCode?: string | null): {
  title: string
  detail: string
  isUnknownOutcome: boolean
} {
  if (!errorCode) {
    return {
      title: '未知异常',
      detail: '服务端发生了未明确分类的执行错误',
      isUnknownOutcome: false,
    }
  }

  if (errorCode === 'MODEL_IMAGE_UNSUPPORTED') {
    return {
      title: '当前模型不支持图片',
      detail: '请在输入框切换到支持视觉的模型后重试。',
      isUnknownOutcome: false,
    }
  }

  if (errorCode === 'MODEL_NOT_FOUND') {
    return {
      title: '模型不可用',
      detail: '当前会话使用的模型不存在或未启用。请在输入框的模型菜单选择可用模型；若暂无可用模型，请先到“设置 → 模型供应商”添加并启用模型。',
      isUnknownOutcome: false,
    }
  }

  if (errorCode.includes('WORKSPACE_BUSY')) {
    return {
      title: '工作区已被占用',
      detail: '当前工作区已有尚未结束的运行任务，同一时间仅允许一个活跃 Run。',
      isUnknownOutcome: false,
    }
  }

  if (errorCode === 'AUTOMATION_RUN_BLOCKED') {
    return { title: '本轮受阻', detail: '有必要步骤无法安全完成。请查看下方说明，补齐所需信息或调整规则后再运行。', isUnknownOutcome: false }
  }
  if (errorCode === 'AUTOMATION_RUN_TIMEOUT') {
    return { title: '自动化运行超时', detail: '本轮达到 30 分钟，已停止发起新步骤。此前已完成的操作不会回滚。', isUnknownOutcome: false }
  }
  if (errorCode === 'AUTOMATION_APPROVAL_REQUIRED') {
    return { title: '需要审批，未执行', detail: '无人值守执行不能等待人工审批。此调用未执行。', isUnknownOutcome: false }
  }

  if (errorCode.includes('TOOL_OUTCOME_UNKNOWN')) {
    return {
      title: '工具执行结果未知',
      detail:
        '该操作已发起，但未能确认完成。系统未自动重放；请先核对实际状态，再决定如何继续。',
      isUnknownOutcome: true,
    }
  }

  if (errorCode === 'EDIT_TEXT_AMBIGUOUS') {
    return { title: '编辑原文匹配到多处', detail: '本次编辑未写入文件。请查看输出中的候选行号，补充能区分位置的上下文后重试。', isUnknownOutcome: false }
  }
  if (errorCode === 'EDIT_TEXT_NOT_FOUND') {
    return { title: '未找到编辑原文', detail: '本次编辑未写入文件。请重新读取相关区段，使用当前原文修正编辑参数后重试。', isUnknownOutcome: false }
  }
  if (errorCode === 'EDIT_RANGES_OVERLAP') {
    return { title: '编辑区间重叠', detail: '本次编辑未写入文件。请合并重叠修改，或使用互不重叠的原文区段。', isUnknownOutcome: false }
  }

  if (errorCode.includes('TOOL_SKIPPED')) {
    return {
      title: '工具已跳过',
      detail: '该工具调用被用户显式拒绝或因前置状态变化跳过。',
      isUnknownOutcome: false,
    }
  }

  if (errorCode.includes('CODEMODE_INTERRUPTED')) {
    return { title: '工具脚本已中断', detail: '服务重启或更新后未自动重放未完成的脚本。已完成的子操作仍然有效，请先核对执行记录。', isUnknownOutcome: false }
  }
  if (errorCode.includes('CODEMODE_UNAVAILABLE')) {
    return { title: '工具脚本暂不可用', detail: '脚本沙箱未能加载，可使用普通工具继续任务。', isUnknownOutcome: false }
  }
  if (errorCode === 'CODEMODE_SYNTAX_ERROR') {
    return {
      title: '脚本语法错误',
      detail: '本次未调用子工具。可让助手直接调用所需工具，只补做失败步骤。若必须使用 Code Mode，请先修正脚本。沙箱报告的首行列号可能与原脚本不同。',
      isUnknownOutcome: false,
    }
  }
  if (errorCode.includes('CODEMODE_EXECUTION_FAILED')) {
    return { title: '工具脚本执行失败', detail: '脚本未成功结束，已完成的工具操作不会回滚，请结合子调用记录处理。', isUnknownOutcome: false }
  }

  if (errorCode.includes('TOOL_TIMEOUT')) {
    return {
      title: '工具执行超时',
      detail: '工具在指定最大容忍时限内未能返回结果。',
      isUnknownOutcome: false,
    }
  }

  if (errorCode.includes('MODEL_IDLE_TIMEOUT')) {
    return { title: '模型输出等待超时', detail: '模型持续未返回文字、推理或工具参数，请稍后重试或检查模型服务连接。', isUnknownOutcome: false }
  }
  if (errorCode.includes('MODEL_TIMEOUT')) {
    return { title: '模型请求超时', detail: '本轮模型生成超过请求总时限，尚未完整提交的工具调用没有执行。', isUnknownOutcome: false }
  }

  if (errorCode.includes('MODEL_EMPTY_RESPONSE')) {
    return {
      title: '模型无响应',
      detail: '模型未输出任何文本或工具调用意图。',
      isUnknownOutcome: false,
    }
  }

  if (errorCode === 'SANDBOX_PLATFORM_UNSUPPORTED') {
    return { title: '沙盒不支持当前平台', detail: '本地沙盒仅支持运行在 Linux 的 Gateway 服务，当前服务平台不可启用或执行沙盒任务。', isUnknownOutcome: false }
  }
  if (errorCode === 'SANDBOX_UNAVAILABLE' || errorCode === 'SANDBOX_DISABLED') {
    return { title: '本地沙盒不可用', detail: '请在系统设置的「本地沙盒」查看原因，修复后重新自检。', isUnknownOutcome: false }
  }
  if (errorCode === 'SANDBOX_PROBE_FAILED') {
    return { title: '沙盒自检未通过', detail: '请检查沙盒工作目录和隔离环境，修复后在系统设置中重新自检。', isUnknownOutcome: false }
  }
  if (errorCode === 'SANDBOX_EXECUTION_MODE_MISMATCH') {
    return { title: '执行模式已变更', detail: '当前会话的执行模式与智能体最新设置不一致，旧会话仅支持查看历史和下载文件，请新建对话继续。', isUnknownOutcome: false }
  }
  if (errorCode === 'SANDBOX_AGENT_BUSY') {
    return { title: '智能体正在使用中', detail: '存在运行中任务、已绑定渠道或关联自动化，暂不允许切换执行模式。', isUnknownOutcome: false }
  }
  if (errorCode === 'SANDBOX_CAPACITY_EXCEEDED') {
    return { title: '沙盒执行容量已满', detail: '当前服务端沙盒并发执行数已达上限，请稍后重试。', isUnknownOutcome: false }
  }
  if (errorCode === 'ATTACHMENT_READ_UNAVAILABLE') {
    return { title: '当前无法读取文件附件', detail: '请选择支持工具调用的模型并检查附件工具权限。', isUnknownOutcome: false }
  }
  if (errorCode === 'ATTACHMENT_STORAGE_FULL') {
    return { title: '附件存储空间不足', detail: '请在 Gateway 所在磁盘释放空间后重试。', isUnknownOutcome: false }
  }
  if (errorCode === 'ATTACHMENT_NOT_FOUND' || errorCode === 'ATTACHMENT_INVALID') {
    return { title: '附件不可用', detail: '请检查文件是否有效，必要时重新添加。', isUnknownOutcome: false }
  }
  if (errorCode === 'SANDBOX_QUOTA_EXCEEDED') {
    return { title: '沙盒文件超过单次限制', detail: '单件最多 50 MiB；每次 Python 执行最多交付 20 件，合计不超过 100 MiB。', isUnknownOutcome: false }
  }
  if (errorCode === 'MCP_RESULT_DELIVERY_FAILED') {
    return { title: 'MCP 结果文件未保存', detail: '远端已返回结果，本地未保存文件。未自动重新调用远端。', isUnknownOutcome: false }
  }
  if (errorCode === 'SANDBOX_FILE_DELIVERY_FAILED') {
    return { title: '沙盒文件交付失败', detail: '数据或报告文件未能提交至会话存储区，未自动重放远端调用。', isUnknownOutcome: false }
  }

  if (errorCode.includes('CONTEXT_COMPACTION_FAILED')) {
    return {
      title: '上下文压缩失败',
      detail: '会话上下文未能完成压缩，请重试或切换到上下文窗口更大的模型。',
      isUnknownOutcome: false,
    }
  }

  return {
    title: '执行异常',
    detail: errorCode,
    isUnknownOutcome: false,
  }
}
