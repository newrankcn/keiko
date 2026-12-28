/** 内置超级管理员角色的固定 ID；后端直接按该 ID 判定全量权限与不可删除约束。 */
export const ADMIN_ROLE_ID = 'admin'

/** 首次初始化 RBAC 时附带写入的默认普通角色 ID（非强制特殊角色，管理员可自由编辑或删除）。 */
export const DEFAULT_MEMBER_ROLE_ID = 'member'

/** 首次初始化 RBAC 时附带写入的默认只读角色 ID（非强制特殊角色，管理员可自由编辑或删除）。 */
export const DEFAULT_VIEWER_ROLE_ID = 'viewer'

/** 系统自动生成的用户 ID 规范格式：`usr_` 前缀 + 12 位小写字母数字。 */
export const USER_ID_PATTERN = /^usr_[a-z0-9]{12}$/

/** 登录用户名规范格式：仅允许小写 ASCII 字母与数字，长度 2–32。 */
export const USERNAME_PATTERN = /^[a-z0-9]{2,32}$/

/** 保留用户名集合，避免与内置系统操作者身份混淆。 */
export const RESERVED_USERNAMES: ReadonlySet<string> = new Set(['system'])

/** 角色自定义 ID 的规范格式：仅允许小写 ASCII 字母、数字及 ._-，长度 2–64。 */
export const ROLE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{1,63}$/

/** 昵称允许的最大视觉字符数（按 Unicode 字素簇计数，兼容复合 Emoji）。 */
export const NICKNAME_MAX_GRAPHEMES = 32

/** 昵称物理 UTF-16 长度上限，防止恶意超长 ZWJ 序列绕过视觉长度限制。 */
const NICKNAME_MAX_CODE_UNITS = 128

const NICKNAME_FORBIDDEN_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200c\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff<>]/
const NICKNAME_NON_ASCII_SPACE = /[^\S ]/
const NICKNAME_MULTI_SPACE = / {2,}/
const NICKNAME_INVISIBLE_ONLY = /^(?: |\u200d|\ufe0e|\ufe0f)+$/
const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' })

/** 权限点分组标识。 */
export type PermissionGroupId = 'workbench' | 'settings'

/** 单个可勾选的原子权限点定义；前后端与扩展白名单共用此目录作为唯一真相源。 */
export interface PermissionDefinition {
  readonly code: PermissionCode
  readonly group: PermissionGroupId
  readonly label: string
  readonly description: string
  /** 是否属于高危操作权限，用于管理界面风险标识。 */
  readonly highRisk?: boolean
  /** 是否显式加入 Host 扩展权限白名单；未标注默认不可授予扩展。 */
  readonly extensionGrantable?: true
}

/** 权限点分组描述，用于角色编辑界面的分组展示。 */
export interface PermissionGroupDefinition {
  readonly id: PermissionGroupId
  readonly label: string
  readonly description: string
}

/** 权限点分组清单。 */
export const PERMISSION_GROUPS: readonly PermissionGroupDefinition[] = [
  {
    id: 'workbench',
    label: '工作台操作',
    description: '控制对话执行、工具审批、项目管理、文件编辑与 Git 提交；基础只读浏览默认对全部已登录成员开放。',
  },
  {
    id: 'settings',
    label: '设置与系统管理',
    description: '控制设置中心各管理模块、模型密钥、扩展宿主、密码保险库、系统备份与用户角色管理。',
  },
] as const

/** 全量原子权限点定义表。 */
export const PERMISSIONS = [
  {
    code: 'chat:write',
    group: 'workbench',
    label: '对话与任务执行',
    description: '新建、修改、删除会话；发送、继续、编辑、取消、恢复任务；上传附件、管理输入队列与回答提问。',
    extensionGrantable: true,
  },
  {
    code: 'chat:approve',
    group: 'workbench',
    label: '工具调用审批',
    description: '批准或拒绝 Agent 发起的文件写入、Shell 命令与 MCP 工具审批请求。',
    extensionGrantable: true,
  },
  {
    code: 'chat:full_access',
    group: 'workbench',
    label: '免审批 Full 模式',
    description: '允许在创建或修改会话时将访问模式切换为 Full（自动放行工具执行）。',
    highRisk: true,
    extensionGrantable: true,
  },
  {
    code: 'project:write',
    group: 'workbench',
    label: '项目与工作树管理',
    description: '新建、编辑、删除项目，以及创建和删除项目 Git 工作树。',
    extensionGrantable: true,
  },
  {
    code: 'automation:manage',
    group: 'workbench',
    label: '自动化管理',
    description: '创建、编辑、启停、手动运行、归档与删除自动化规则；执行任务须同时具备对话执行权限。',
    highRisk: true,
  },
  {
    code: 'file_manager:read',
    group: 'workbench',
    label: '文件管理器查看',
    description: '在文件管理器中浏览宿主机目录、搜索文件名路径及读取文件内容（无特权目录限制）。',
    highRisk: true,
  },
  {
    code: 'file_manager:write',
    group: 'workbench',
    label: '文件管理器编辑与修改',
    description: '在文件管理器中新建、编辑保存、重命名、删除文件与目录（含根目录修改，无特权目录限制）。',
    highRisk: true,
  },
  {
    code: 'git:write',
    group: 'workbench',
    label: 'Git 提交与推送',
    description: '对 Git 仓库执行提交、推送至远端，以及调用模型生成提交信息。',
  },
  {
    code: 'browser:view',
    group: 'workbench',
    label: '观看托管浏览器',
    description: '查看实例共享的浏览器状态、标签与画面，可能看到其他操作者打开的已登录页面。',
  },
  {
    code: 'browser:operate',
    group: 'workbench',
    label: '操作托管浏览器',
    description: '须同时具备观看权限；允许启停浏览器、接管控制权和操作共享的已登录网页。',
    highRisk: true,
  },
  {
    code: 'agent:manage',
    group: 'settings',
    label: '智能体与技能管理',
    description: '新增、编辑、删除智能体，修改智能体访问模式、模型绑定与默认工作约定，以及安装/卸载技能。',
    extensionGrantable: true,
  },
  {
    code: 'provider:manage',
    group: 'settings',
    label: '模型提供商管理',
    description: '新增、编辑、删除模型提供商与模型，拉取远端模型列表，以及查看/修改明文 API Key。',
    extensionGrantable: true,
  },
  {
    code: 'mcp:manage',
    group: 'settings',
    label: 'MCP 服务管理',
    description: '新增、编辑、删除、连通性测试与发现 MCP Server。',
    extensionGrantable: true,
  },
  {
    code: 'channel:reply',
    group: 'workbench',
    label: '同步回复至渠道',
    description: '将 Web 发起任务的最终回答发送到当前会话已授权的渠道用户或群聊。',
  },
  {
    code: 'channel:manage',
    group: 'settings',
    label: '消息渠道管理',
    description: '查看并修改企业微信等外部消息渠道配置及账号凭据 Secret。',
    extensionGrantable: true,
  },
  {
    code: 'memory:manage',
    group: 'settings',
    label: 'Agent 记忆管理',
    description: '查看、编辑、删除 Agent 文件记忆与召回审计，以及发起和应用记忆整理草稿。',
    extensionGrantable: true,
  },
  {
    code: 'extension:manage',
    group: 'settings',
    label: '扩展中心管理',
    description: '查看扩展完整管理信息，安装、配置、重启共享扩展宿主与卸载扩展。',
    highRisk: true,
  },
  {
    code: 'vault:manage',
    group: 'settings',
    label: '密码保险库管理',
    description: '查看保险库状态，执行初始化、解锁、锁定与修改主口令。',
    highRisk: true,
  },
  {
    code: 'system:manage',
    group: 'settings',
    label: '系统设置、备份与运维',
    description: '修改系统设置、检查与应用更新、导出/恢复整机备份、清空 Trace 与重试/取消后台任务。',
    highRisk: true,
  },
  {
    code: 'user:manage',
    group: 'settings',
    label: '用户管理',
    description: '创建、编辑、禁用、删除用户账号，分配用户角色，以及重置密码与强制下线。',
    highRisk: true,
  },
  {
    code: 'role:manage',
    group: 'settings',
    label: '角色与权限管理',
    description: '查看权限点目录，创建、编辑、删除自定义角色并配置角色权限点。',
    highRisk: true,
  },
] as const

/** 合法的权限点字符串联合类型。 */
export type PermissionCode = (typeof PERMISSIONS)[number]['code']

/** 显式开放给 Host 扩展申请的白名单权限点联合类型。 */
export type ExtensionGrantablePermissionCode = Extract<
  (typeof PERMISSIONS)[number],
  { readonly extensionGrantable: true }
>['code']

/** 所有已登记权限点代码列表。 */
export const ALL_PERMISSION_CODES: readonly PermissionCode[] = PERMISSIONS.map((item) => item.code)

/** 显式开放给 Host 扩展申请的白名单权限点列表（未标注默认不可授予扩展）。 */
export const EXTENSION_GRANTABLE_PERMISSION_CODES: readonly ExtensionGrantablePermissionCode[] = Object.freeze(
  PERMISSIONS
    .filter((item): item is Extract<(typeof PERMISSIONS)[number], { readonly extensionGrantable: true }> =>
      'extensionGrantable' in item && item.extensionGrantable === true)
    .map((item) => item.code),
)

const permissionCodeSet = new Set<string>(ALL_PERMISSION_CODES)

/** 首次初始化时预置 `member` 角色的默认权限集合。 */
export const DEFAULT_MEMBER_PERMISSIONS: readonly PermissionCode[] = [
  'chat:write',
  'chat:approve',
  'project:write',
  'git:write',
]

/** 首次初始化时预置 `viewer` 角色的默认权限集合（基础读视图默认对已登录成员开放）。 */
export const DEFAULT_VIEWER_PERMISSIONS: readonly PermissionCode[] = []

/** 判断给定字符串是否为已登记的合法权限点代码。 */
export function isPermissionCode(value: unknown): value is PermissionCode {
  return typeof value === 'string' && permissionCodeSet.has(value)
}

/** 校验自定义角色 ID 是否满足纯小写规范。 */
export function isValidRoleId(value: unknown): value is string {
  return typeof value === 'string' && ROLE_ID_PATTERN.test(value)
}

/** 校验系统生成的用户 ID 格式（`usr_` + 12 位小写字母或数字）。 */
export function isValidUserId(value: unknown): value is string {
  return typeof value === 'string' && USER_ID_PATTERN.test(value)
}

/** 校验登录用户名：仅允许小写 ASCII 字母或数字，长度 2–32，且不能为保留字。 */
export function isValidUsername(value: unknown): value is string {
  return typeof value === 'string' && USERNAME_PATTERN.test(value) && !RESERVED_USERNAMES.has(value)
}

/**
 * 校验用户展示昵称（支持中英文、数字、常见符号与 Emoji）：
 * - 去首尾空格后按字素簇计 1–32 个字符，且物理长度不超过 128；
 * - 禁止控制字符、换行/制表/全角及不间断空白、连续多空格、`<` `>`、BiDi 双向覆盖符及非 Emoji 零宽字符；
 * - 保留 `\u200d` / `\ufe0e` / `\ufe0f` 以支持复合 Emoji，但拒绝首尾裸 ZWJ 或无可见字符的隐身昵称。
 */
export function isValidNickname(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > NICKNAME_MAX_CODE_UNITS) return false
  if (
    NICKNAME_FORBIDDEN_CHARS.test(trimmed) ||
    NICKNAME_NON_ASCII_SPACE.test(trimmed) ||
    NICKNAME_MULTI_SPACE.test(trimmed) ||
    trimmed.startsWith('\u200d') ||
    trimmed.endsWith('\u200d') ||
    NICKNAME_INVISIBLE_ONLY.test(trimmed)
  ) {
    return false
  }
  const graphemes = Array.from(graphemeSegmenter.segment(trimmed)).length
  return graphemes >= 1 && graphemes <= NICKNAME_MAX_GRAPHEMES
}

/** 校验密码强度基线（8–128 字符，非全空白，不允许控制字符）。 */
export function isValidPassword(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 8 &&
    value.length <= 128 &&
    value.trim().length > 0 &&
    !/[\u0000-\u001f\u007f]/.test(value)
  )
}

/** 用户账号状态。 */
export type UserStatus = 'active' | 'disabled'

/** 角色简要信息，用于用户详情与当前登录主体展示。 */
export interface RoleSummary {
  id: string
  name: string
}

/** 角色完整视图。 */
export interface RoleView {
  id: string
  name: string
  description: string | null
  permissions: readonly PermissionCode[]
  /** 绑定该角色的用户数量。 */
  userCount: number
  createdAt: string
  updatedAt: string
  /** 乐观锁修订标识（透传至 If-Match）。 */
  revision: string
}

/** 用户完整视图（不包含密码哈希与令牌版本号）。 */
export interface UserView {
  id: string
  username: string
  nickname: string
  status: UserStatus
  roleIds: readonly string[]
  roles: readonly RoleSummary[]
  lastLoginAt: string | null
  createdAt: string
  updatedAt: string
  /** 乐观锁修订标识（透传至 If-Match）。 */
  revision: string
}

/** 当前已认证主体的身份与实时权限快照。 */
export interface AuthPrincipalView {
  kind: 'user' | 'gateway-token'
  userId: string
  username: string
  nickname: string
  isAdmin: boolean
  roles: readonly RoleSummary[]
  permissions: readonly PermissionCode[]
}

/** 免鉴权探测当前实例的认证模式与登录入口可用性。 */
export interface AuthModeResponse {
  /** 是否已完成首个管理员初始化（为 true 时启用账号密码登录与角色权限校验）。 */
  initialized: boolean
  /** 启用内置用户认证后，Web 端是否允许折叠切换使用 Gateway Token 登录。 */
  allowGatewayTokenWebLogin: boolean
  /** 当前 Gateway 的持久实例标识，用于 Web 端按实例独立定位本地登录态。 */
  instanceId?: string
}

/** 账号密码登录请求体；仅支持通过用户名登录（服务端按小写匹配）。 */
export interface LoginInput {
  username: string
  password: string
}

/** 登录或初始化首个管理员成功响应。 */
export interface LoginResponse {
  token: string
  expiresAt: string
  principal: AuthPrincipalView
}

/** 初始化首个管理员的账号信息；userId 由系统自动生成，可在不带 Token 时首次建号。 */
export interface BootstrapAdminInput {
  username: string
  nickname: string
  password: string
}

/** 当前用户修改本人密码请求体。 */
export interface ChangeMyPasswordInput {
  currentPassword: string
  newPassword: string
}

/** 当前用户修改本人密码响应；返回刷新后的新 JWT 以保持当前页在线。 */
export interface ChangeMyPasswordResponse {
  token: string
  expiresAt: string
}

/** 活跃会话续期响应；沿用当前账号与 token_version 重新签发完整有效期的 JWT。 */
export interface RenewSessionResponse {
  token: string
  expiresAt: string
}

/** 退出登录请求体；revokeAll 为 true 时递增 token_version 使全部设备旧 JWT 立即失效。 */
export interface LogoutInput {
  revokeAll?: boolean
}

/** 创建用户请求体；userId 由系统自动生成。 */
export interface CreateUserInput {
  username: string
  nickname: string
  password: string
  roleIds: readonly string[]
  status?: UserStatus
}

/** 更新用户资料、状态或角色的请求体（仅合并提交字段）。 */
export interface UpdateUserInput {
  username?: string
  nickname?: string
  status?: UserStatus
  roleIds?: readonly string[]
}

/** 管理员重置用户密码请求体。 */
export interface ResetUserPasswordInput {
  newPassword: string
}

/** 创建自定义角色请求体。 */
export interface CreateRoleInput {
  /** 可选自定义角色 ID；省略时由服务端生成稳定 ID。 */
  id?: string
  name: string
  description?: string | null
  permissions: readonly PermissionCode[]
}

/** 更新角色请求体（仅合并提交字段；内置 admin 角色不可修改权限）。 */
export interface UpdateRoleInput {
  name?: string
  description?: string | null
  permissions?: readonly PermissionCode[]
}

/** 权限点目录查询响应。 */
export interface PermissionCatalogResponse {
  groups: readonly PermissionGroupDefinition[]
  permissions: readonly PermissionDefinition[]
}
