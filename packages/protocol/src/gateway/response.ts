import type { SkillDiagnostic } from '../domain/skill.js'

/** 消息采用精确记录 ID 游标的 HTTP 协议版本；不改变 /v1 路由前缀。 */
export const GATEWAY_PROTOCOL_VERSION = 3

/** 普通 JSON 响应的唯一包络；成功 code 为 0，data 保留业务对象，无数据时为 null。 */
export interface GatewayResponse<T> {
  code: number
  data: T
  msg: string
}

/** HTTP 失败提供请求定位标识，并按需补充公开诊断和最新修订；其他传输可省略定位标识。 */
export interface GatewayErrorData {
  /** 尚未受理的消息中已失效的暂存项，只回传请求本身携带的 ID。 */
  unavailableAttachmentIds?: readonly string[]
  /** 本次 HTTP 请求的诊断标识，可在 Gateway 日志中查找，不参与业务幂等。 */
  requestId?: string
  /** 已建立的宿主操作标识；预检被拒绝时仍可查询该操作的结果。 */
  operationId?: string
  diagnostics?: readonly SkillDiagnostic[]
  settingsRevision?: string
  /** 资源乐观锁冲突时由服务端返回的最新修订令牌，便于诊断与刷新对齐。 */
  currentRevision?: string
  /** 私有命令桥保留公开 API 错误事实，数字码仅用于 HTTP。 */
  extensionError?: import('../extension/common.js').KeikoErrorDetails
  job?: import('./jobs.js').JobSummary
}

/** 固定数字码与默认 HTTP 状态、可读说明；登记后不得重排或复用号码。 */
export interface GatewayHttpErrorDefinition {
  code: number
  status: number
  message: string
}

/** 每 100 个号码划分一类；内部字符串用于领域事实，数字码仅用于 HTTP 响应。 */
export const GATEWAY_HTTP_ERRORS = {
  // 50000–50099：通用异常
  INTERNAL_ERROR: { code: 50001, status: 500, message: '服务内部异常' },
  INVALID_ARGUMENTS: { code: 50002, status: 400, message: '请求参数不合法' },
  REQUEST_TOO_LARGE: { code: 50003, status: 413, message: '请求内容超过允许大小' },
  ROUTE_NOT_FOUND: { code: 50004, status: 404, message: '接口不存在' },
  INVALID_JSON: { code: 50005, status: 400, message: '请求 JSON 格式不合法' },
  UNSUPPORTED_MEDIA_TYPE: { code: 50006, status: 415, message: '不支持的请求内容类型' },
  HTTP_REQUEST_ERROR: { code: 50007, status: 400, message: 'HTTP 请求不合法' },
  SETTINGS_INVALID: { code: 50008, status: 400, message: '配置不合法' },
  RESOURCE_VERSION_CONFLICT: { code: 50009, status: 409, message: '资源已被其他操作修改，请刷新后重试' },
  PRECONDITION_REQUIRED: { code: 50010, status: 428, message: '本次写入缺少版本标识，请刷新后重试' },
  // 50100–50199：鉴权与访问安全
  GATEWAY_AUTH_REQUIRED: { code: 50101, status: 401, message: '缺少 Gateway Token' },
  GATEWAY_AUTH_INVALID: { code: 50102, status: 401, message: 'Gateway Token 无效' },
  FORBIDDEN_CORS: { code: 50104, status: 403, message: 'Origin 不在允许范围' },
  GATEWAY_HOST_FORBIDDEN: { code: 50105, status: 403, message: 'Gateway 监听地址不受允许' },
  // 50200–50299：Gateway
  GATEWAY_NOT_READY: { code: 50201, status: 503, message: 'Gateway 尚未就绪或正在排空' },
  GATEWAY_PORT_IN_USE: { code: 50202, status: 409, message: 'Gateway 端口已占用' },
  GATEWAY_PROTOCOL_MISMATCH: { code: 50203, status: 409, message: 'Gateway 协议版本不兼容' },
  GATEWAY_CREDENTIALS_UNAVAILABLE: { code: 50204, status: 503, message: 'Gateway 凭据不可用' },
  GATEWAY_SERVICE_CONFLICT: { code: 50205, status: 409, message: 'Gateway 服务配置冲突' },
  GATEWAY_SERVICE_ALREADY_INSTALLED: { code: 50206, status: 409, message: 'Gateway 服务已安装' },
  GATEWAY_SERVICE_NOT_INSTALLED: { code: 50207, status: 404, message: 'Gateway 服务未安装' },
  GATEWAY_SERVICE_COMMAND_FAILED: { code: 50208, status: 500, message: 'Gateway 服务命令失败' },
  GATEWAY_SERVICE_INVALID: { code: 50209, status: 400, message: 'Gateway 服务定义不合法' },
  GATEWAY_SERVICE_UNSUPPORTED: { code: 50210, status: 400, message: '不支持当前服务管理方式' },
  RUNTIME_STOPPED: { code: 50211, status: 503, message: '执行器已停止' },
  RUNTIME_STOP_TIMEOUT: { code: 50212, status: 503, message: '执行器停止超时' },
  GATEWAY_RESTART_UNAVAILABLE: { code: 50213, status: 409, message: '当前服务不支持在页面重启' },
  GATEWAY_RESTART_BUSY: { code: 50214, status: 409, message: '服务正在重启或有其他维护操作' },
  GATEWAY_RESTART_CHANGED: { code: 50215, status: 409, message: '服务或待恢复的备份已变化，请重新确认' },
  // 50300–50399：Agent 与 Skill
  AGENT_NOT_FOUND: { code: 50301, status: 404, message: 'Agent 不存在' },
  AGENT_ACCESS_MODE_MANAGED_EXTERNALLY: { code: 50302, status: 409, message: 'Agent 访问模式由宿主管理' },
  SKILL_NOT_FOUND: { code: 50303, status: 404, message: 'Skill 不存在' },
  SKILL_INVALID: { code: 50304, status: 400, message: 'Skill 定义不合法' },
  SKILL_NAME_CONFLICT: { code: 50305, status: 409, message: 'Skill 名称冲突' },
  SKILL_SOURCE_UNAVAILABLE: { code: 50306, status: 503, message: 'Skill 来源不可用' },
  SKILL_SOURCE_CHANGED: { code: 50307, status: 409, message: 'Skill 来源已变化' },
  SKILL_CATALOG_TOO_LARGE: { code: 50308, status: 400, message: 'Skill 目录超过限制' },
  AGENT_CONFIGURATION_MANAGED_EXTERNALLY: { code: 50309, status: 409, message: 'Agent 配置由宿主管理' },
  AGENT_ID_CONFLICT: { code: 50310, status: 409, message: 'Agent ID 已存在' },
  AGENT_IN_USE: { code: 50311, status: 409, message: 'Agent 仍有任务、执行器、共享资源或后台操作占用' },
  AGENT_IS_DEFAULT: { code: 50312, status: 409, message: '不能删除默认 Agent' },
  AGENT_DELETING: { code: 50313, status: 409, message: 'Agent 专属数据清理尚未完成' },
  AGENT_DELETION_CONFIRMATION_REQUIRED: { code: 50314, status: 428, message: '请先预览并确认永久删除范围' },
  AGENT_DELETION_FAILED: { code: 50315, status: 500, message: 'Agent 已停止使用，专属数据清理未完成' },
  SKILL_STAGE_NOT_FOUND: { code: 50316, status: 404, message: '技能预检或上传会话不存在或已过期' },
  SKILL_DOWNLOAD_FAILED: { code: 50317, status: 502, message: '远程技能拉取失败' },
  SKILL_ARCHIVE_INVALID: { code: 50318, status: 400, message: '技能压缩包或文件格式不合法' },
  SKILL_READ_ONLY: { code: 50319, status: 403, message: '内置或只读技能不可修改或卸载' },
  // 50400–50499：工作目录与项目
  PROJECT_NOT_FOUND: { code: 50403, status: 404, message: '项目不存在或不适用于当前 Agent' },
  PROJECT_IN_USE: { code: 50405, status: 409, message: '项目仍有关联会话' },
  WORKING_DIRECTORY_CHANGED: { code: 50406, status: 409, message: '所选工作目录在创建期间变化' },
  INVALID_PATH: { code: 50407, status: 400, message: '路径不合法或不可读取' },
  PATH_ESCAPE: { code: 50408, status: 400, message: '路径超出授权范围' },
  DIRECTORY_NOT_FOUND: { code: 50409, status: 404, message: '目录不存在' },
  FILE_NOT_FOUND: { code: 50410, status: 404, message: '文件不存在' },
  PARENT_DIRECTORY_NOT_FOUND: { code: 50411, status: 400, message: '父目录不存在' },
  WORKING_DIRECTORY_REQUIRED: { code: 50412, status: 400, message: '当前操作需要工作目录' },
  PATH_FORBIDDEN: { code: 50413, status: 403, message: '路径访问被禁止' },
  FILE_ALREADY_EXISTS: { code: 50414, status: 409, message: '目标文件或目录已存在' },
  FILE_TOO_LARGE: { code: 50415, status: 413, message: '文件超过 512 KiB 读写限制' },
  FILE_NOT_TEXT: { code: 50416, status: 415, message: '文件不是可编辑的 UTF-8 文本' },
  DIRECTORY_NOT_EMPTY: { code: 50417, status: 409, message: '目录非空，请确认后递归删除' },
  UPLOAD_TOO_LARGE: { code: 50418, status: 413, message: '上传文件超过 10 MiB 大小限制' },
  UPLOAD_BUSY: { code: 50419, status: 503, message: '文件上传繁忙，本次未写入' },
  // 50500–50599：Session
  SESSION_NOT_FOUND: { code: 50501, status: 404, message: '会话不存在' },
  SESSION_BUSY: { code: 50502, status: 409, message: '会话正在使用，不能删除' },
  WORKSPACE_BUSY: { code: 50503, status: 409, message: '同一会话已有未结束任务' },
  SESSION_EXPIRED: { code: 50504, status: 409, message: '会话已过期' },
  SESSION_ROUTE_CHANGED: { code: 50505, status: 409, message: '会话路由已变化' },
  SESSION_KEY_CONFLICT: { code: 50506, status: 409, message: '会话键已绑定其他 Agent' },
  SESSION_CHANNEL_MISMATCH: { code: 50507, status: 400, message: '请求与会话来源不匹配' },
  SESSION_PROJECT_CONFLICT: { code: 50508, status: 409, message: '会话项目归属冲突' },
  SESSION_AGENT_MISMATCH: { code: 50509, status: 409, message: '会话 Agent 不匹配' },
  // 50600–50699：Run 与工具执行
  RUN_NOT_FOUND: { code: 50601, status: 404, message: '任务不存在' },
  IDEMPOTENCY_CONFLICT: { code: 50602, status: 409, message: '幂等键对应不同请求' },
  MISSING_IDEMPOTENCY_KEY: { code: 50603, status: 400, message: '缺少 Idempotency-Key' },
  MESSAGE_EDIT_CONFLICT: { code: 50604, status: 409, message: '待编辑消息已变化或不允许编辑' },
  RUN_CONTINUATION_CONFLICT: { code: 50605, status: 409, message: '任务不符合接续条件' },
  RUN_DEPENDENCY_CHANGED: { code: 50606, status: 409, message: '任务执行依赖已变化' },
  RUN_NOT_ACTIVE: { code: 50608, status: 409, message: '任务当前未处于活动状态' },
  RUN_TERMINAL: { code: 50609, status: 409, message: '任务已进入终态' },
  TOOL_ARGUMENT_INVALID: { code: 50610, status: 400, message: '工具参数不合法' },
  TOOL_NAME_INVALID: { code: 50611, status: 400, message: '工具名称不合法' },
  TOOL_NAME_COLLISION: { code: 50612, status: 400, message: '工具名称冲突' },
  TOOL_NOT_FOUND: { code: 50613, status: 404, message: '工具不存在' },
  TOOL_INVOCATION_NOT_FOUND: { code: 50614, status: 404, message: '工具调用记录不存在' },
  TOOL_CALL_CONFLICT: { code: 50615, status: 409, message: '工具调用身份冲突' },
  TOOL_CALL_IN_PROGRESS: { code: 50616, status: 409, message: '工具调用尚未退出' },
  TOOL_TIMEOUT: { code: 50617, status: 504, message: '工具执行超时' },
  TOOL_OUTCOME_UNKNOWN: { code: 50618, status: 409, message: '工具副作用结果无法确认' },
  TOOL_CANCELLED: { code: 50619, status: 409, message: '工具调用已取消' },
  TOOL_DENIED: { code: 50620, status: 403, message: '工具调用被拒绝' },
  TOOL_EXECUTION_FAILED: { code: 50621, status: 500, message: '工具执行失败' },
  TOOL_POLICY_INVALID: { code: 50622, status: 400, message: '工具策略不合法' },
  TOOL_VERSION_CHANGED: { code: 50623, status: 409, message: '工具版本已变化' },
  TOOL_VERSION_MISSING: { code: 50624, status: 409, message: '缺少工具版本' },
  CODEMODE_EXECUTION_FAILED: { code: 50625, status: 500, message: 'Code Mode 执行失败' },
  CODEMODE_INTERRUPTED: { code: 50626, status: 409, message: 'Code Mode 执行中断' },
  CODEMODE_UNAVAILABLE: { code: 50627, status: 503, message: 'Code Mode 不可用' },
  EDIT_TEXT_AMBIGUOUS: { code: 50628, status: 409, message: '编辑原文匹配到多处' },
  EDIT_TEXT_NOT_FOUND: { code: 50629, status: 409, message: '未找到编辑原文' },
  EDIT_RANGES_OVERLAP: { code: 50630, status: 400, message: '编辑区间重叠' },
  CODEMODE_SYNTAX_ERROR: { code: 50631, status: 400, message: 'Code Mode 脚本语法错误，未调用工具' },
  QUESTION_NOT_FOUND: { code: 50632, status: 404, message: '问题不存在' },
  QUESTION_CONFLICT: { code: 50633, status: 409, message: '问题已处理、过期或任务已停止' },
  QUESTION_FORBIDDEN: { code: 50634, status: 403, message: '该任务或调用位置不能使用 Web 提问' },
  // 50700–50799：Approval
  APPROVAL_NOT_FOUND: { code: 50701, status: 404, message: '审批记录不存在' },
  APPROVAL_EXPIRED: { code: 50702, status: 409, message: '审批已过期' },
  APPROVAL_CONFLICT: { code: 50703, status: 409, message: '审批已处理或状态冲突' },
  APPROVAL_CONTEXT_CHANGED: { code: 50704, status: 409, message: '审批上下文已变化' },
  APPROVAL_TIMEOUT: { code: 50705, status: 409, message: '审批等待超时' },
  // 50800–50899：模型与供应商
  MODEL_PROVIDER_NOT_FOUND: { code: 50801, status: 404, message: '模型供应商不存在' },
  MODEL_NOT_FOUND: { code: 50802, status: 404, message: '模型不存在或未启用' },
  MODEL_PROVIDER_CONFLICT: { code: 50803, status: 409, message: '模型供应商标识重复' },
  MODEL_ID_CONFLICT: { code: 50804, status: 409, message: '模型标识重复' },
  MODEL_IN_USE: { code: 50805, status: 409, message: '模型仍被 Agent 引用' },
  MODEL_BINDING_MANAGED_EXTERNALLY: { code: 50806, status: 409, message: 'Agent 模型绑定由宿主管理' },
  MODEL_PROVIDER_REQUEST_FAILED: { code: 50807, status: 502, message: '远端模型发现失败' },
  MODEL_CREDENTIALS_UNAVAILABLE: { code: 50808, status: 503, message: '模型凭据不可用' },
  MODEL_TIMEOUT: { code: 50809, status: 504, message: '模型请求超时' },
  MODEL_IDLE_TIMEOUT: { code: 50810, status: 504, message: '模型连续无有效输出超时' },
  MODEL_ERROR: { code: 50811, status: 502, message: '模型请求失败' },
  MODEL_EMPTY_RESPONSE: { code: 50812, status: 502, message: '模型未返回可用正文' },
  MODEL_INVALID_RESPONSE: { code: 50813, status: 502, message: '模型响应格式不合法' },
  MODEL_CONTEXT_OVERFLOW: { code: 50814, status: 400, message: '模型上下文超过窗口' },
  ORCA_AUTH_REQUIRED: { code: 50815, status: 409, message: 'Orca 授权已失效，请在提供商管理中重新授权' },
  ORCA_MODEL_UNAVAILABLE: { code: 50816, status: 409, message: 'Orca 授权已变更或套餐模型不可用，请重新选择模型' },
  ORCA_POINTS_UNAVAILABLE: { code: 50817, status: 402, message: 'Orca 个人积分不足、已到期或账户不可用' },
  ORCA_PERMISSION_DENIED: { code: 50818, status: 403, message: 'Orca 套餐权益或授权范围不足，请检查授权并刷新套餐' },
  ORCA_REQUEST_FAILED: { code: 50819, status: 502, message: 'Orca 请求失败，请稍后重试' },
  ORCA_FLOW_INVALID: { code: 50820, status: 409, message: '授权流程已过期、已结束或不属于当前登录' },
  ORCA_CALLBACK_REQUIRED: { code: 50821, status: 409, message: '请在 Gateway 所在电脑授权，或配置并登记 HTTPS 对外访问地址' },
  ORCA_AUTH_FAILED: { code: 50822, status: 502, message: 'Orca 换码未成功，请重新发起授权' },
  ORCA_RATE_LIMITED: { code: 50823, status: 429, message: 'Orca 请求过于频繁，请稍后重试' },
  ORCA_REQUEST_CONFLICT: { code: 50824, status: 409, message: 'Orca 请求内容与幂等键冲突' },
  ORCA_REQUEST_TOO_LARGE: { code: 50825, status: 413, message: 'Orca 请求超过 32 MiB，请缩短对话或减少附件' },
  ORCA_INVALID_REQUEST: { code: 50826, status: 400, message: 'Orca 请求参数不合法' },
  ORCA_CREDENTIALS_UNAVAILABLE: { code: 50827, status: 503, message: 'Orca 私有凭据读写失败，请检查本机存储和权限' },
  ORCA_RESPONSE_INCOMPLETE: { code: 50828, status: 502, message: 'Orca 响应中断，可能已计费，请核对后再试' },
  // 50900–50999：MCP
  MCP_SERVER_NOT_FOUND: { code: 50901, status: 404, message: 'MCP Server 不存在' },
  MCP_SERVER_CONFLICT: { code: 50902, status: 409, message: 'MCP Server 标识冲突' },
  MCP_SERVER_IN_USE: { code: 50903, status: 409, message: 'MCP Server 被活动任务引用' },
  MCP_SERVER_DISABLED: { code: 50904, status: 409, message: 'MCP Server 已禁用' },
  MCP_CONFIG_INVALID: { code: 50906, status: 400, message: 'MCP 配置不合法' },
  MCP_VERSION_CONFLICT: { code: 50907, status: 409, message: 'MCP 配置或目录版本冲突' },
  MCP_CREDENTIALS_UNAVAILABLE: { code: 50909, status: 500, message: 'MCP 凭据不可读写' },
  MCP_CONNECTION_FAILED: { code: 50910, status: 502, message: 'MCP 连接失败' },
  MCP_INITIALIZE_FAILED: { code: 50911, status: 502, message: 'MCP 初始化失败' },
  MCP_DISCOVERY_FAILED: { code: 50912, status: 502, message: 'MCP 工具发现失败' },
  MCP_CATALOG_LIMIT_EXCEEDED: { code: 50913, status: 502, message: 'MCP Catalog 超过限制' },
  MCP_CATALOG_STALE: { code: 50914, status: 409, message: 'MCP Catalog 已过期' },
  MCP_TOOL_CATALOG_STALE: { code: 50915, status: 409, message: 'MCP 工具目录已过期' },
  MCP_TOOL_NOT_FOUND: { code: 50916, status: 404, message: 'MCP Tool 不存在' },
  MCP_TOOL_CHANGED: { code: 50917, status: 409, message: 'MCP Tool 已变化' },
  MCP_SERVER_UNAVAILABLE: { code: 50918, status: 502, message: 'MCP Server 不可用' },
  MCP_PROTOCOL_ERROR: { code: 50919, status: 502, message: 'MCP 协议响应不合法' },
  MCP_TIMEOUT: { code: 50920, status: 504, message: 'MCP 请求超时' },
  MCP_RESULT_UNSUPPORTED: { code: 50921, status: 502, message: 'MCP 返回不支持的结果类型' },
  MCP_AUTH_REQUIRED: { code: 50922, status: 502, message: 'MCP Server 需要认证或 OAuth 登录授权' },
  MCP_OAUTH_FAILED: { code: 50923, status: 502, message: 'MCP OAuth 授权或令牌刷新失败' },
  MCP_OAUTH_FLOW_NOT_FOUND: { code: 50924, status: 404, message: 'MCP OAuth 授权会话不存在或已过期' },
  MCP_OAUTH_FLOW_CONFLICT: { code: 50925, status: 409, message: 'MCP OAuth 授权会话状态冲突' },
  MCP_OAUTH_CALLBACK_INVALID: { code: 50926, status: 400, message: 'MCP OAuth 回调地址无效或与当前授权会话不匹配' },
  MCP_RESULT_DELIVERY_FAILED: { code: 50927, status: 500, message: 'MCP 调用已返回，本地未保存结果文件' },
  // 51000–51099：扩展
  EXTENSION_NOT_FOUND: { code: 51001, status: 404, message: '扩展不存在' },
  EXTENSION_METHOD_NOT_FOUND: { code: 51002, status: 404, message: '扩展贡献不存在' },
  CONFIG_REVISION_CONFLICT: { code: 51003, status: 409, message: '配置修订冲突' },
  EXTENSION_ACTIVATION_STALE: { code: 51005, status: 409, message: '扩展激活身份已失效' },
  EXTENSION_IN_USE: { code: 51006, status: 409, message: '扩展仍被任务或调用引用' },
  EXTENSION_RESTART_REQUIRED: { code: 51007, status: 409, message: '当前修改需要重启' },
  EXTENSION_VERSION_NOT_INSTALLED: { code: 51009, status: 400, message: '扩展版本未安装' },
  EXTENSION_INTEGRITY_MISMATCH: { code: 51010, status: 409, message: '扩展内容完整性不匹配' },
  EXTENSION_STARTING: { code: 51013, status: 503, message: '扩展正在启动' },
  EXTENSION_UNAVAILABLE: { code: 51014, status: 503, message: '扩展不可用' },
  EXTENSION_DRAINING: { code: 51015, status: 503, message: '扩展正在排空' },
  EXTENSION_PAYLOAD_TOO_LARGE: { code: 51016, status: 413, message: '扩展调用内容超过大小限制' },
  EXTENSION_CALL_TIMEOUT: { code: 51017, status: 504, message: '扩展调用超时' },
  EXTENSION_CALL_OUTCOME_UNKNOWN: { code: 51018, status: 504, message: '扩展写调用结果未知' },
  EXTENSION_CALL_FAILED: { code: 51019, status: 502, message: '扩展处理器失败' },
  EXTENSION_CALL_RESULT_INVALID: { code: 51020, status: 502, message: '扩展返回结果不合法' },
  EXTENSION_CALL_INPUT_INVALID: { code: 51021, status: 400, message: '扩展调用参数不符合 Schema' },
  EXTENSION_CALL_CONFLICT: { code: 51022, status: 409, message: '扩展调用 ID 冲突' },
  EXTENSION_FEATURE_UNSUPPORTED: { code: 51023, status: 400, message: '不支持当前扩展操作' },
  EXTENSION_SOURCE_UNSUPPORTED: { code: 51024, status: 400, message: '不支持扩展来源类型' },
  EXTENSION_PACKAGE_INVALID: { code: 51025, status: 400, message: '扩展包不合法' },
  EXTENSION_PACKAGE_LIMIT_EXCEEDED: { code: 51026, status: 400, message: '扩展包超过资源限制' },
  EXTENSION_MANIFEST_INVALID: { code: 51027, status: 400, message: '扩展 Manifest 不合法' },
  EXTENSION_MODULE_INVALID: { code: 51028, status: 400, message: '扩展模块不合法' },
  EXTENSION_JSON_INVALID: { code: 51029, status: 400, message: '扩展 JSON 不合法' },
  EXTENSION_SCHEMA_UNSUPPORTED: { code: 51030, status: 400, message: '不支持扩展 Schema' },
  EXTENSION_CONFIG_INCOMPATIBLE: { code: 51031, status: 400, message: '扩展配置不兼容' },
  EXTENSION_API_INCOMPATIBLE: { code: 51032, status: 400, message: '扩展 API 不兼容' },
  EXTENSION_REGISTRATION_INVALID: { code: 51035, status: 400, message: '扩展贡献注册不合法' },
  EXTENSION_ACTIVATION_FAILED: { code: 51040, status: 400, message: '扩展激活失败' },
  EXTENSION_ACTIVATION_TIMEOUT: { code: 51041, status: 400, message: '扩展激活超时' },
  EXTENSION_DISPOSAL_FAILED: { code: 51042, status: 400, message: '扩展清理失败' },
  EXTENSION_DISPOSAL_TIMEOUT: { code: 51043, status: 400, message: '扩展清理超时' },
  EXTENSION_STARTUP_BUDGET_EXCEEDED: { code: 51044, status: 400, message: '扩展启动超过预算' },
  EXTENSION_RECOVERY_FAILED: { code: 51048, status: 400, message: '扩展依赖恢复失败' },
  EXTENSION_CONFIRMATION_REQUIRED: { code: 51054, status: 400, message: '扩展操作缺少必要确认' },
  EXTENSION_HOST_BUSY: { code: 51055, status: 503, message: '扩展宿主请求容量已满' },
  EXTENSION_HOST_EXITED: { code: 51056, status: 503, message: '扩展宿主已退出' },
  EXTENSION_HOST_DISCONNECTED: { code: 51057, status: 503, message: '扩展宿主通道已断开' },
  EXTENSION_HOST_UNRESPONSIVE: { code: 51058, status: 503, message: '扩展宿主无响应' },
  EXTENSION_HOST_PROTOCOL_MISMATCH: { code: 51059, status: 409, message: '扩展宿主协议或构建版本不匹配' },
  EXTENSION_HOST_OWNERSHIP_UNVERIFIED: { code: 51060, status: 409, message: '扩展宿主物理所有权无法核验' },
  EXTENSION_HOST_CRASH_LIMIT: { code: 51061, status: 503, message: '扩展宿主频繁故障，自动恢复已停止' },
  EXTENSION_HOST_OPERATION_PENDING: { code: 51062, status: 409, message: '扩展宿主操作仍在进行' },
  EXTENSION_INSTALL_FAILED: { code: 51063, status: 500, message: '扩展安装失败' },
  // 51100–51199：记忆与历史召回
  MEMORY_NOT_FOUND: { code: 51101, status: 404, message: '记忆文件不存在' },
  MEMORY_VERSION_CONFLICT: { code: 51102, status: 409, message: '记忆文件版本冲突' },
  MEMORY_CAPACITY_EXCEEDED: { code: 51103, status: 409, message: '记忆容量超限' },
  MEMORY_TOKEN_BUDGET_EXCEEDED: { code: 51104, status: 409, message: '记忆 Token 预算超限' },
  MEMORY_DISABLED: { code: 51105, status: 403, message: '当前任务未装配记忆能力' },
  MEMORY_UNAVAILABLE: { code: 51106, status: 503, message: '记忆存取不可用' },
  CONTEXT_DOCUMENT_INVALID: { code: 51107, status: 400, message: '上下文源文件不合法' },
  CONTEXT_DOCUMENT_UNAVAILABLE: { code: 51108, status: 503, message: '上下文源文件不可用' },
  HISTORY_CURSOR_INVALID: { code: 51109, status: 400, message: '历史游标非法或失效' },
  HISTORY_RECALL_DISABLED: { code: 51110, status: 403, message: '当前任务未装配历史召回' },
  HISTORY_SOURCE_UNAVAILABLE: { code: 51111, status: 404, message: '历史来源无权读取或已失效' },
  HISTORY_VERSION_CONFLICT: { code: 51112, status: 409, message: '历史来源版本冲突' },
  MEMORY_CURATION_NOT_FOUND: { code: 51113, status: 404, message: '记忆整理任务不存在' },
  MEMORY_CURATION_BUSY: { code: 51114, status: 409, message: '记忆整理任务正忙' },
  MEMORY_CURATION_STALE: { code: 51115, status: 409, message: '记忆整理候选已失效' },
  MEMORY_CURATION_PAUSED: { code: 51116, status: 409, message: '记忆整理已暂停' },
  MEMORY_CURATION_CAPACITY_EXCEEDED: { code: 51117, status: 409, message: '记忆整理任务容量超限' },
  MEMORY_CURATION_UNAVAILABLE: { code: 51118, status: 503, message: '记忆整理不可用' },
  // 51200–51299：消息渠道
  CHANNEL_ACCOUNT_NOT_FOUND: { code: 51201, status: 404, message: '渠道账号不存在' },
  CHANNEL_ACCOUNT_BUSY: { code: 51202, status: 409, message: '渠道账号正忙' },
  CHANNEL_CONFIG_INVALID: { code: 51203, status: 400, message: '渠道配置不合法' },
  CHANNEL_ROUTE_INVALID: { code: 51204, status: 400, message: '渠道路由不合法' },
  CHANNEL_ACCOUNT_IDENTITY_MISMATCH: { code: 51206, status: 409, message: '渠道账号身份不匹配' },
  CHANNEL_ACCOUNT_ID_RETIRED: { code: 51207, status: 409, message: '渠道账号 ID 已退役，不能复用' },
  CHANNEL_ACCOUNT_DISABLED: { code: 51208, status: 409, message: '渠道账号已停用' },
  CHANNEL_ACCOUNT_REMOVED: { code: 51209, status: 409, message: '渠道账号已移除' },
  CHANNEL_ACCESS_REVOKED: { code: 51210, status: 403, message: '渠道访问已撤销' },
  CHANNEL_CREDENTIALS_UNAVAILABLE: { code: 51212, status: 503, message: '渠道凭据不可用' },
  CHANNEL_AUTH_FAILED: { code: 51213, status: 401, message: '渠道认证失败' },
  CHANNEL_CONNECTION_FAILED: { code: 51214, status: 502, message: '渠道连接失败' },
  CHANNEL_CONNECTION_REPLACED: { code: 51215, status: 409, message: '渠道连接已替换' },
  CHANNEL_MESSAGE_INVALID: { code: 51216, status: 400, message: '渠道消息不合法' },
  CHANNEL_CALLBACK_CACHE_FULL: { code: 51217, status: 503, message: '渠道回调缓存已满' },
  CHANNEL_INGRESS_FAILED: { code: 51218, status: 500, message: '渠道接收失败' },
  CHANNEL_MESSAGE_ID_CONFLICT: { code: 51219, status: 409, message: '渠道消息身份冲突' },
  CHANNEL_RUN_CONTROL_FORBIDDEN: { code: 51221, status: 403, message: '不允许控制其他来源任务' },
  CHANNEL_INPUT_EMPTY: { code: 51222, status: 400, message: '渠道消息为空' },
  CHANNEL_INPUT_TOO_LARGE: { code: 51223, status: 413, message: '渠道输入过大' },
  CHANNEL_QUEUE_FULL: { code: 51224, status: 409, message: '渠道队列已满' },
  CHANNEL_INGRESS_RECORD_LIMIT: { code: 51225, status: 409, message: '渠道接收记录超过限额' },
  CHANNEL_MESSAGE_UNSUPPORTED: { code: 51226, status: 400, message: '不支持渠道消息类型' },
  CHANNEL_REPLY_ACK_TIMEOUT: { code: 51227, status: 504, message: '渠道回复确认超时' },
  CHANNEL_REPLY_REJECTED: { code: 51228, status: 502, message: '渠道回复被拒绝' },
  CHANNEL_REPLY_OUTCOME_UNKNOWN: { code: 51229, status: 502, message: '渠道回复结果未知' },
  CHANNEL_DELIVERY_FAILED: { code: 51230, status: 502, message: '渠道投递失败' },
  CHANNEL_ACCOUNT_RECONFIGURED: { code: 51231, status: 409, message: '渠道账号的机器人配置已更换' },
  // 51300–51399：附件
  ATTACHMENT_INVALID: { code: 51301, status: 400, message: '附件 ID、格式或内容不合法' },
  ATTACHMENT_TOO_LARGE: { code: 51302, status: 413, message: '附件超过字节限制' },
  ATTACHMENT_LIMIT_EXCEEDED: { code: 51303, status: 400, message: '单次附件数量或大小超限' },
  ATTACHMENT_NOT_FOUND: { code: 51304, status: 404, message: '附件不存在、尚未就绪或归属不符' },
  ATTACHMENT_ALREADY_BOUND: { code: 51305, status: 409, message: '已发送附件不能单独删除' },
  MODEL_IMAGE_UNSUPPORTED: { code: 51306, status: 400, message: '当前模型不支持图片输入' },
  ATTACHMENT_STORAGE_FULL: { code: 51307, status: 507, message: '附件存储空间不足，请释放空间后重试' },
  ATTACHMENT_READ_UNAVAILABLE: { code: 51308, status: 400, message: '当前无法读取文件附件，请选择支持工具调用的模型并检查附件工具权限' },
  // 51400–51499：存储
  STORAGE_LOCKED: { code: 51401, status: 503, message: '存储被其他实例锁定' },
  STORAGE_OPEN_FAILED: { code: 51402, status: 503, message: '存储打开失败' },
  STORAGE_VERSION_UNSUPPORTED: { code: 51403, status: 503, message: '存储版本不受支持' },
  STORAGE_ID_CONFLICT: { code: 51406, status: 409, message: '存储实体 ID 冲突' },
  STORAGE_HOME_INVALID: { code: 51407, status: 400, message: '存储根目录不合法' },
  STORAGE_PERMISSION_DENIED: { code: 51408, status: 403, message: '存储访问被拒绝' },
  STORAGE_IDENTITY_MISMATCH: { code: 51409, status: 500, message: '存储身份不匹配' },
  STORAGE_CONSISTENCY_ERROR: { code: 51410, status: 500, message: '存储一致性异常' },
  // 51500–51599：Trace
  TRACE_NOT_FOUND: { code: 51501, status: 404, message: '链路或 Span 不存在' },
  TELEMETRY_UNAVAILABLE: { code: 51502, status: 503, message: '本地观察暂不可用' },
  TELEMETRY_BUSY: { code: 51503, status: 503, message: '观察查询繁忙，请稍后重试' },
  // 51600–51699：会话计划文档
  PLAN_NOT_FOUND: { code: 51601, status: 404, message: '计划不存在或不属于当前会话' },
  PLAN_VERSION_CONFLICT: { code: 51602, status: 409, message: '计划修订冲突，请重新读取' },
  PLAN_INVALID: { code: 51603, status: 400, message: '计划文件或元数据无效' },
  PLAN_LIMIT_EXCEEDED: { code: 51604, status: 400, message: '计划数量或正文大小超过上限' },
  PLAN_UNAVAILABLE: { code: 51605, status: 503, message: '会话计划存取不可用' },
  PLAN_OUTPUT_LIMIT: { code: 51606, status: 400, message: '计划全文超过工具输出上限' },
  PLAN_FORBIDDEN: { code: 51607, status: 403, message: '当前任务不能访问会话计划' },
  // 51700–51799：系统设置与更新检查；远端仓库认证失败不等同于 Gateway 鉴权失败。
  SYSTEM_SETTINGS_UNAVAILABLE: { code: 51701, status: 503, message: '当前 Gateway 未提供系统设置' },
  KEIKO_UPDATE_PREFERENCES_INVALID: { code: 51702, status: 400, message: '更新偏好不可读取或格式无效' },
  KEIKO_UPDATE_PREFERENCES_BUSY: { code: 51703, status: 409, message: '更新偏好正在保存，请稍后重试' },
  KEIKO_UPDATE_PREFERENCES_WRITE_FAILED: { code: 51704, status: 503, message: '更新偏好保存失败，请检查文件权限' },
  KEIKO_UPDATE_REGISTRY_INVALID: { code: 51705, status: 400, message: '更新源无效或不支持其协议' },
  KEIKO_REGISTRY_AUTH_INVALID: { code: 51706, status: 400, message: '更新源认证配置无效' },
  KEIKO_REGISTRY_AUTH_REQUIRED: { code: 51707, status: 502, message: '更新源拒绝访问（HTTP 401/403），请检查下载源和文件访问权限' },
  KEIKO_UPDATE_DOWNLOAD_FAILED: { code: 51708, status: 502, message: '无法连接更新源，请稍后重试' },
  KEIKO_UPDATE_REGISTRY_NOT_FOUND: { code: 51709, status: 502, message: '更新源中找不到包或通道，或当前账号无访问权限' },
  KEIKO_UPDATE_CHANNEL_NOT_FOUND: { code: 51710, status: 502, message: '更新通道不可用' },
  KEIKO_UPDATE_INVALID_VERSION: { code: 51711, status: 502, message: '无法确定有效版本，请检查当前版本和更新源' },
  KEIKO_UPDATE_INVALID_RESULT: { code: 51712, status: 502, message: '更新源返回的版本元数据无效' },
  KEIKO_UPDATE_DOWNLOAD_INVALID: { code: 51713, status: 502, message: '更新源返回了无效地址' },
  KEIKO_UPDATE_CHECK_TIMEOUT: { code: 51714, status: 504, message: '检查更新超时，请稍后重试' },
  KEIKO_UPDATE_BUSY: { code: 51715, status: 409, message: 'Gateway 正在更新，或仍有未结束的任务，请稍后重试' },
  KEIKO_UPDATE_UNSUPPORTED_INSTALLATION: { code: 51716, status: 409, message: '当前安装不支持页面更新，请使用终端更新' },
  KEIKO_UPDATE_STATE_INVALID: { code: 51717, status: 503, message: '更新记录或进程身份无法确认，请检查更新日志' },
  KEIKO_UPDATE_COMMAND_FAILED: { code: 51718, status: 503, message: '更新命令失败，请检查更新结果和日志' },
  KEIKO_UPDATE_TARGET_CHANGED: { code: 51719, status: 409, message: '更新源、通道或版本已变化，请重新检查更新' },
  // 51800–51899：共享业务操作
  JOB_NOT_FOUND: { code: 51801, status: 404, message: '业务操作不存在' },
  JOB_CONFLICT: { code: 51802, status: 409, message: '业务操作正在执行或不允许此动作' },
  JOB_TYPE_UNSUPPORTED: { code: 51803, status: 409, message: '业务操作类型不受支持' },
  JOB_FACTS_CONFLICT: { code: 51804, status: 409, message: '操作范围与当前事实不一致' },
  JOB_INTERRUPTED: { code: 51805, status: 409, message: '操作中断，请核对后重试' },
  // 51900–51999：Git 提交与推送；消息只含固定说明或有界的脱敏提示，不返回 Git 原始输出。
  GIT_UNAVAILABLE: { code: 51901, status: 503, message: 'Git 不可用或无法读取仓库状态' },
  GIT_REPOSITORY_ROOT_REQUIRED: { code: 51902, status: 400, message: '查看改动、提交和推送需要 Git 仓库根目录' },
  GIT_CONFLICTS: { code: 51903, status: 409, message: '存在未解决的冲突' },
  GIT_NOTHING_TO_COMMIT: { code: 51904, status: 409, message: '没有可提交的改动' },
  GIT_DETACHED_HEAD: { code: 51905, status: 409, message: '当前不在分支上或尚无提交，不能推送' },
  GIT_REMOTE_NOT_FOUND: { code: 51906, status: 400, message: '远端仓库不存在' },
  GIT_UPSTREAM_NOT_CONFIGURED: { code: 51907, status: 409, message: '当前分支未配置上游，请选择远端' },
  GIT_COMMIT_FAILED: { code: 51908, status: 409, message: 'Git 提交失败' },
  GIT_INDEX_SYNC_FAILED: { code: 51909, status: 500, message: '提交已创建，但暂存区同步失败' },
  GIT_PUSH_FAILED: { code: 51910, status: 502, message: 'Git 推送失败' },
  GIT_OPERATION_BUSY: { code: 51911, status: 409, message: '目录仍有任务执行或 Git 操作进行中' },
  GIT_CHANGE_NOT_FOUND: { code: 51912, status: 404, message: '该文件当前没有未提交的改动' },
  // 52000–52099：实例级秘密保险库；错误不得携带口令、秘密或密钥材料。
  VAULT_UNAVAILABLE: { code: 52001, status: 503, message: '保险库配置或密文不可用' },
  VAULT_LOCKED: { code: 52002, status: 409, message: '保险库已锁定' },
  VAULT_UNLOCK_FAILED: { code: 52003, status: 403, message: '保险库口令不正确' },
  VAULT_ALREADY_INITIALIZED: { code: 52004, status: 409, message: '保险库已经初始化' },
  VAULT_NOT_INITIALIZED: { code: 52005, status: 409, message: '保险库尚未初始化' },
  VAULT_ITEM_NOT_FOUND: { code: 52006, status: 404, message: '秘密记录不存在' },
  VAULT_SECRET_INPUT_REQUIRED: { code: 52007, status: 400, message: '本次审批缺少必要的安全输入' },
  VAULT_NAME_CONFLICT: { code: 52008, status: 409, message: '保险库记录名称已存在' },
  // 52100–52199：整机数据备份与导入恢复；错误不得携带口令或凭据内容。
  BACKUP_BUSY: { code: 52101, status: 409, message: '当前有其他备份或恢复操作正在进行，请稍后重试' },
  BACKUP_PASSPHRASE_REQUIRED: { code: 52102, status: 400, message: '该备份已加密，请提供 8 到 1024 个字符的备份口令' },
  BACKUP_PASSPHRASE_INVALID: { code: 52103, status: 403, message: '备份口令不正确或归档内容已被篡改' },
  BACKUP_ARCHIVE_INVALID: { code: 52104, status: 400, message: '备份归档格式无效、已损坏或校验不通过' },
  BACKUP_VERSION_INCOMPATIBLE: { code: 52105, status: 409, message: '备份由更新版本的 Keiko 或不兼容数据库结构生成，无法导入当前版本' },
  BACKUP_SESSION_NOT_FOUND: { code: 52106, status: 404, message: '备份上传或预检会话不存在或已过期' },
  BACKUP_FAILED: { code: 52107, status: 500, message: '备份导出或恢复准备失败' },
  // 52200–52299：会话任务组
  TASK_GROUP_NOT_FOUND: { code: 52201, status: 404, message: '任务组不存在或不属于当前会话' },
  TASK_GROUP_CONFLICT: { code: 52202, status: 409, message: '任务组状态已变化或已结束，无法继续修改' },
  TASK_GROUP_CURSOR_INVALID: { code: 52203, status: 409, message: '任务列表已变化，请重新读取第一页' },
  // 52300–52399：用户认证、角色与权限管理
  PERMISSION_DENIED: { code: 52301, status: 403, message: '当前账号缺少执行此操作的权限' },
  AUTH_INVALID_CREDENTIALS: { code: 52302, status: 401, message: '账号或密码不正确' },
  USER_DISABLED: { code: 52303, status: 403, message: '当前账号已被禁用' },
  AUTH_RATE_LIMITED: { code: 52304, status: 429, message: '登录尝试过于频繁，请稍后再试' },
  AUTH_ALREADY_INITIALIZED: { code: 52305, status: 409, message: '用户管理已经初始化，无法重复初始化' },
  AUTH_NOT_INITIALIZED: { code: 52306, status: 409, message: '用户管理尚未初始化，请先创建首个管理员' },
  USER_NOT_FOUND: { code: 52307, status: 404, message: '用户不存在' },
  USER_ID_CONFLICT: { code: 52308, status: 409, message: '用户 ID 已存在或与其他用户标识冲突' },
  USERNAME_CONFLICT: { code: 52309, status: 409, message: '用户名已存在或与其他用户标识冲突' },
  ROLE_NOT_FOUND: { code: 52310, status: 404, message: '角色不存在' },
  ROLE_NAME_CONFLICT: { code: 52311, status: 409, message: '角色名称已存在' },
  ROLE_ADMIN_PROTECTED: { code: 52312, status: 409, message: '内置管理员角色受系统保护，不可删除或修改权限' },
  ROLE_IN_USE: { code: 52313, status: 409, message: '该角色仍有绑定用户，无法删除' },
  LAST_ADMIN_PROTECTED: { code: 52314, status: 409, message: '至少需要保留一名启用状态的管理员账号' },
  PASSWORD_POLICY_VIOLATION: { code: 52315, status: 400, message: '密码长度需在 8 到 128 个字符之间且不能包含控制字符' },

  // 52400–52499：托管浏览器；错误不携带调试端点、凭据或页面数据。
  BROWSER_NOT_AVAILABLE: { code: 52401, status: 503, message: '托管浏览器环境不可用' },
  BROWSER_NOT_RUNNING: { code: 52402, status: 409, message: '托管浏览器尚未运行' },
  BROWSER_BUSY: { code: 52403, status: 409, message: '托管浏览器正在被接管或切换控制权' },
  BROWSER_TAKEOVER_REQUIRED: { code: 52404, status: 403, message: '当前连接未持有浏览器控制权' },
  BROWSER_STREAM_TICKET_INVALID: { code: 52405, status: 401, message: '画面连接票据无效或已过期' },
  BROWSER_PAGE_CHANGED: { code: 52406, status: 409, message: '浏览器页面已变化，请等待最新画面' },
  BROWSER_PROCESS_FAILED: { code: 52407, status: 500, message: '托管浏览器启动、运行或回收失败' },
  BROWSER_STREAM_LIMIT: { code: 52408, status: 429, message: '浏览器画面连接或票据已达上限' },
  BROWSER_INSTALL_FAILED: { code: 52409, status: 500, message: '内置浏览器下载、校验或解压失败' },

  // 52500–52599：工作区终端。
  TERMINAL_TICKET_INVALID: { code: 52501, status: 401, message: '终端连接票据无效或已过期' },
  TERMINAL_LIMIT: { code: 52502, status: 429, message: '终端会话已达上限，请关闭不用的终端' },
  TERMINAL_SESSION_ENDED: { code: 52503, status: 410, message: '原终端会话已结束，重新连接会在当前标签打开新会话' },

  // 52600–52699：控制面事件流。
  STREAM_TICKET_INVALID: { code: 52601, status: 401, message: '事件流连接票据无效或已过期' },
  STREAM_LIMIT: { code: 52602, status: 429, message: '事件流连接或待用票据已达上限' },

  // 52700–52799：自动化（Automations）。
  AUTOMATION_NOT_FOUND: { code: 52701, status: 404, message: '自动化规则不存在' },
  AUTOMATION_LOG_NOT_FOUND: { code: 52702, status: 404, message: '自动化执行日志不存在' },
  AUTOMATION_SCHEDULE_INVALID: { code: 52703, status: 400, message: '自动化调度计划配置不合法' },
  AUTOMATION_TIMEZONE_INVALID: { code: 52704, status: 400, message: '自动化时区不合法' },
  AUTOMATION_ONE_SHOT_IN_PAST: { code: 52705, status: 400, message: '一次性计划触发时间必须晚于当前时间' },
  AUTOMATION_DST_NONEXISTENT: { code: 52706, status: 400, message: '所选本地时间落在夏令时不存在时段，请重新选择' },
  AUTOMATION_STATE_CONFLICT: { code: 52707, status: 409, message: '当前自动化规则状态不允许此操作' },
  AUTOMATION_BUSY: { code: 52708, status: 409, message: '自动化规则仍有未结束的执行任务' },
  AUTOMATION_TARGET_LOCKED: { code: 52709, status: 409, message: '已创建专属会话后不可修改执行智能体、项目或会话模式，请新建规则' },
  AUTOMATION_SESSION_UNAVAILABLE: { code: 52710, status: 409, message: '自动化专属会话不可用或已被删除' },
  AUTOMATION_FORBIDDEN: { code: 52711, status: 403, message: '无权操作该自动化规则' },
  AUTOMATION_REAL_USER_REQUIRED: { code: 52712, status: 403, message: '自动化仅支持真实登录账号使用，不支持 Gateway Token' },
  AUTOMATION_OPTIMIZE_BUSY: { code: 52713, status: 429, message: '草稿优化正在进行中，请稍候' },
  AUTOMATION_OPTIMIZE_TIMEOUT: { code: 52714, status: 504, message: '草稿优化超时，请稍后重试' },
  AUTOMATION_HIGH_FREQUENCY_CONFIRMATION_REQUIRED: { code: 52715, status: 428, message: '高频执行会显著增加模型与存储消耗，请确认后再启用' },

  // 52800–52899：本地沙盒执行与会话文件交付。
  SANDBOX_PLATFORM_UNSUPPORTED: { code: 52801, status: 400, message: '当前服务运行平台不支持沙盒执行模式' },
  SANDBOX_UNAVAILABLE: { code: 52802, status: 503, message: '沙盒执行环境当前不可用' },
  SANDBOX_EXECUTION_MODE_MISMATCH: { code: 52803, status: 409, message: '会话执行模式与智能体当前配置不一致，请新建会话' },
  SANDBOX_AGENT_BUSY: { code: 52804, status: 409, message: '智能体仍有在途任务、渠道绑定或自动化规则，暂不可切换执行模式' },
  SANDBOX_CAPACITY_EXCEEDED: { code: 52805, status: 503, message: '沙盒计算并发已满，请稍后重试' },
  SANDBOX_QUOTA_EXCEEDED: { code: 52806, status: 413, message: '沙盒文件超过单次数量或大小限制' },
  SANDBOX_FILE_DELIVERY_FAILED: { code: 52807, status: 500, message: '工具结果已返回，但沙盒文件提交失败' },
} as const satisfies Record<string, GatewayHttpErrorDefinition>

export type GatewayHttpErrorName = keyof typeof GATEWAY_HTTP_ERRORS

/** 未登记异常使用固定 INTERNAL_ERROR，禁止按名称哈希或运行时排序分配新码。 */
export function getGatewayHttpError(name: string): GatewayHttpErrorDefinition {
  return Object.hasOwn(GATEWAY_HTTP_ERRORS, name)
    ? GATEWAY_HTTP_ERRORS[name as GatewayHttpErrorName]
    : GATEWAY_HTTP_ERRORS.INTERNAL_ERROR
}

const errorNames = new Map<number, GatewayHttpErrorName>(
  Object.entries(GATEWAY_HTTP_ERRORS).map(([name, error]) => [error.code, name as GatewayHttpErrorName]),
)

/** SDK 将数字业务码还原为可读标识；未知服务端新码仍由 responseCode 原样保留。 */
export function getGatewayHttpErrorName(code: number): GatewayHttpErrorName | undefined {
  return errorNames.get(code)
}

/** 构造成功包络；用于空成功和 HTTP 统一序列化，避免响应字段在路由中漂移。 */
export function gatewaySuccess<T>(data: T): GatewayResponse<T> {
  return { code: 0, data, msg: 'success' }
}

/** 校验传输包络的基础形状；data 的业务类型由具体接口契约定义。 */
export function isGatewayResponse(value: unknown): value is GatewayResponse<unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const response = value as Partial<GatewayResponse<unknown>>
  return typeof response.code === 'number' && Number.isSafeInteger(response.code) && response.code >= 0
    && typeof response.msg === 'string' && Object.hasOwn(value, 'data')
}
