import crypto from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  ADMIN_ROLE_ID,
  ALL_PERMISSION_CODES,
  DEFAULT_MEMBER_PERMISSIONS,
  DEFAULT_MEMBER_ROLE_ID,
  DEFAULT_VIEWER_PERMISSIONS,
  DEFAULT_VIEWER_ROLE_ID,
  GATEWAY_ERROR_CODES,
  isPermissionCode,
  isValidRoleId,
  isValidNickname,
  isValidUsername,
  type AuthPrincipalView,
  type CreateRoleInput,
  type CreateUserInput,
  type PermissionCode,
  type RoleSummary,
  type RoleView,
  type UpdateRoleInput,
  type UpdateUserInput,
  type UserStatus,
  type UserView,
} from '@keiko/protocol/gateway'
import { parsePositiveVersion, resourceVersionConflict } from '../../transport/http/concurrency.js'

interface UserRow {
  id: string
  username: string
  nickname: string
  passwordHash: string
  status: UserStatus
  tokenVersion: number
  lastLoginAt: string | null
  createdAt: string
  updatedAt: string
  version: number
}

interface RoleRow {
  id: string
  name: string
  description: string | null
  permissions: string
  createdAt: string
  updatedAt: string
  version: number
}

/** 供认证层校验密码和 token_version 的内部用户记录。 */
export interface StoredAuthUser {
  id: string
  username: string
  nickname: string
  passwordHash: string
  status: UserStatus
  tokenVersion: number
  version: number
}

const USER_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'
const USER_ID_RANDOM_LENGTH = 12
const USER_ID_MAX_UNBIASED_BYTE = Math.floor(256 / USER_ID_ALPHABET.length) * USER_ID_ALPHABET.length
const USER_ID_MAX_GENERATION_ATTEMPTS = 8

function generateUserId(): string {
  let suffix = ''
  while (suffix.length < USER_ID_RANDOM_LENGTH) {
    const bytes = crypto.randomBytes(16)
    for (const byte of bytes) {
      if (byte >= USER_ID_MAX_UNBIASED_BYTE) continue
      suffix += USER_ID_ALPHABET[byte % USER_ID_ALPHABET.length]
      if (suffix.length === USER_ID_RANDOM_LENGTH) break
    }
  }
  return `usr_${suffix}`
}

function rbacError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

function normalizeRoleName(value: unknown): string {
  if (typeof value !== 'string') throw rbacError('INVALID_ARGUMENTS', '角色名称必须为非空字符串')
  const trimmed = value.trim()
  if (trimmed.length < 1 || trimmed.length > 64 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw rbacError('INVALID_ARGUMENTS', '角色名称长度需在 1 到 64 个字符之间且不能包含控制字符')
  }
  return trimmed
}

function normalizeRoleDescription(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw rbacError('INVALID_ARGUMENTS', '角色说明必须为字符串')
  const trimmed = value.trim()
  if (trimmed.length > 256 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw rbacError('INVALID_ARGUMENTS', '角色说明不能超过 256 个字符且不能包含控制字符')
  }
  return trimmed || null
}

function normalizePermissions(value: unknown): PermissionCode[] {
  if (!Array.isArray(value)) throw rbacError('INVALID_ARGUMENTS', 'permissions 必须是权限点代码数组')
  const unique = new Set<PermissionCode>()
  for (const item of value) {
    if (!isPermissionCode(item)) {
      throw rbacError('INVALID_ARGUMENTS', `包含未登记的权限点: ${String(item)}`)
    }
    unique.add(item)
  }
  return [...unique]
}

function normalizeRoleIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw rbacError('INVALID_ARGUMENTS', 'roleIds 必须是角色 ID 数组')
  const unique = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) {
      throw rbacError('INVALID_ARGUMENTS', 'roleIds 中存在无效的角色 ID')
    }
    unique.add(item.trim())
  }
  return [...unique]
}

function normalizeUserStatus(value: unknown): UserStatus {
  if (value !== 'active' && value !== 'disabled') {
    throw rbacError('INVALID_ARGUMENTS', '用户状态只能为 active 或 disabled')
  }
  return value
}

function parseStoredPermissions(roleId: string, raw: string): PermissionCode[] {
  if (roleId === ADMIN_ROLE_ID) return [...ALL_PERMISSION_CODES]
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(isPermissionCode)
  } catch {
    return []
  }
}

/**
 * 全局业务库中的 RBAC 存储与事务不变量管理。
 * 所有状态变更在同步 BEGIN IMMEDIATE 事务内完成，不依赖数据库触发器。
 */
export class RbacStore {
  constructor(private readonly db: Database.Database) {
    this.ensureDefaultRoles()
  }

  /**
   * 幂等保障内置 `admin` 角色始终存在；首次空库初始化时附带创建 `member` / `viewer` 模板角色。
   * 仅 `admin` 受系统硬保护，其余角色可由管理员自由编辑或删除。
   */
  ensureDefaultRoles(): void {
    const now = new Date().toISOString()
    this.db.transaction(() => {
      const roleCount = (this.db.prepare('SELECT count(*) AS total FROM roles').get() as { total: number }).total
      this.db.prepare(`
        INSERT OR IGNORE INTO roles (id, name, description, permissions, created_at, updated_at, version)
        VALUES (?, ?, ?, ?, ?, ?, 1)
      `).run(
        ADMIN_ROLE_ID,
        '管理员',
        '系统内置管理员角色，自动拥有全部权限且不可删除或缩减权限。',
        JSON.stringify(ALL_PERMISSION_CODES),
        now,
        now,
      )
      if (roleCount === 0) {
        this.db.prepare(`
          INSERT OR IGNORE INTO roles (id, name, description, permissions, created_at, updated_at, version)
          VALUES (?, ?, ?, ?, ?, ?, 1)
        `).run(
          DEFAULT_MEMBER_ROLE_ID,
          '普通成员',
          '团队日常协作默认角色，支持对话执行、审批、项目管理与 Git 提交，不含文件管理器及系统高危管理权限。',
          JSON.stringify(DEFAULT_MEMBER_PERMISSIONS),
          now,
          now,
        )
        this.db.prepare(`
          INSERT OR IGNORE INTO roles (id, name, description, permissions, created_at, updated_at, version)
          VALUES (?, ?, ?, ?, ?, ?, 1)
        `).run(
          DEFAULT_VIEWER_ROLE_ID,
          '只读成员',
          '仅浏览工作台会话、项目、文件与只读信息，不具备任何写操作或管理权限。',
          JSON.stringify(DEFAULT_VIEWER_PERMISSIONS),
          now,
          now,
        )
      }
    }).immediate()
  }

  /** 返回当前库中内置用户总数。 */
  countUsers(): number {
    return (this.db.prepare('SELECT count(*) AS total FROM users').get() as { total: number }).total
  }

  /** 返回是否已初始化至少一名内置用户。 */
  hasUsers(): boolean {
    return this.countUsers() > 0
  }

  /** 返回是否至少存在一名处于启用状态的内置管理员账号（用于关闭 Token 登录前防锁死校验）。 */
  hasActiveAdmin(): boolean {
    const count = (this.db.prepare(`
      SELECT count(DISTINCT u.id) AS total
      FROM users u
      INNER JOIN user_roles ur ON ur.user_id = u.id
      WHERE u.status = 'active' AND ur.role_id = ?
    `).get(ADMIN_ROLE_ID) as { total: number }).total
    return count > 0
  }

  /** 列出所有角色及各自绑定人数，内置 admin 固定置顶。 */
  listRoles(): RoleView[] {
    const rows = this.db.prepare(`
      SELECT
        r.id,
        r.name,
        r.description,
        r.permissions,
        r.created_at AS createdAt,
        r.updated_at AS updatedAt,
        r.version,
        (SELECT count(*) FROM user_roles ur WHERE ur.role_id = r.id) AS userCount
      FROM roles r
      ORDER BY CASE WHEN r.id = ? THEN 0 ELSE 1 END, r.created_at ASC, r.id ASC
    `).all(ADMIN_ROLE_ID) as (RoleRow & { userCount: number })[]
    return rows.map((row) => this.mapRole(row, row.userCount))
  }

  /** 查询单个角色；不存在返回 null。 */
  getRole(roleId: string): RoleView | null {
    const row = this.db.prepare(`
      SELECT
        r.id,
        r.name,
        r.description,
        r.permissions,
        r.created_at AS createdAt,
        r.updated_at AS updatedAt,
        r.version,
        (SELECT count(*) FROM user_roles ur WHERE ur.role_id = r.id) AS userCount
      FROM roles r
      WHERE r.id = ?
    `).get(roleId) as (RoleRow & { userCount: number }) | undefined
    return row ? this.mapRole(row, row.userCount) : null
  }

  /** 创建自定义角色；校验名称唯一与权限点合法性。 */
  createRole(input: CreateRoleInput): RoleView {
    const name = normalizeRoleName(input.name)
    const description = normalizeRoleDescription(input.description)
    const permissions = normalizePermissions(input.permissions)
    let id: string
    if (input.id !== undefined) {
      if (!isValidRoleId(input.id)) {
        throw rbacError('INVALID_ARGUMENTS', '角色 ID 仅允许小写字母、数字及 ._-，长度 2–64 个字符')
      }
      if (input.id === ADMIN_ROLE_ID) {
        throw rbacError(GATEWAY_ERROR_CODES.ROLE_ADMIN_PROTECTED, '不能创建与内置管理员同名的角色 ID')
      }
      id = input.id
    } else {
      id = `role_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`
    }

    const now = new Date().toISOString()
    return this.db.transaction(() => {
      const existingById = this.db.prepare('SELECT id FROM roles WHERE id = ?').get(id)
      if (existingById) throw rbacError(GATEWAY_ERROR_CODES.ROLE_NAME_CONFLICT, `角色 ID 已存在: ${id}`)
      const existingByName = this.db.prepare('SELECT id FROM roles WHERE name = ?').get(name)
      if (existingByName) throw rbacError(GATEWAY_ERROR_CODES.ROLE_NAME_CONFLICT, `角色名称已存在: ${name}`)
      this.db.prepare(`
        INSERT INTO roles (id, name, description, permissions, created_at, updated_at, version)
        VALUES (?, ?, ?, ?, ?, ?, 1)
      `).run(id, name, description, JSON.stringify(permissions), now, now)
      return this.getRole(id)!
    }).immediate()
  }

  /** 更新角色；内置 admin 禁止修改权限集，其余字段支持局部合并与乐观锁校验。 */
  updateRole(roleId: string, input: UpdateRoleInput, expectedRevision?: string): RoleView {
    const hasName = input.name !== undefined
    const hasDescription = input.description !== undefined
    const hasPermissions = input.permissions !== undefined
    if (!hasName && !hasDescription && !hasPermissions) {
      throw rbacError('INVALID_ARGUMENTS', '至少提供一个可更新的角色字段')
    }
    if (roleId === ADMIN_ROLE_ID && hasPermissions) {
      throw rbacError(GATEWAY_ERROR_CODES.ROLE_ADMIN_PROTECTED, '内置管理员角色的权限不可修改')
    }

    const nextName = hasName ? normalizeRoleName(input.name) : undefined
    const nextDescription = hasDescription ? normalizeRoleDescription(input.description) : undefined
    const nextPermissions = hasPermissions ? normalizePermissions(input.permissions) : undefined
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      const row = this.db.prepare(`
        SELECT id, name, description, permissions, created_at AS createdAt, updated_at AS updatedAt, version
        FROM roles WHERE id = ?
      `).get(roleId) as RoleRow | undefined
      if (!row) throw rbacError(GATEWAY_ERROR_CODES.ROLE_NOT_FOUND, `角色不存在: ${roleId}`)
      if (expectedRevision !== undefined) {
        const expectedVersion = parsePositiveVersion(expectedRevision)
        if (expectedVersion === null || row.version !== expectedVersion) {
          throw resourceVersionConflict('角色已被其他操作修改，请刷新后重试', String(row.version))
        }
      }
      if (nextName !== undefined && nextName !== row.name) {
        const conflict = this.db.prepare('SELECT id FROM roles WHERE name = ? AND id != ?').get(nextName, roleId)
        if (conflict) throw rbacError(GATEWAY_ERROR_CODES.ROLE_NAME_CONFLICT, `角色名称已存在: ${nextName}`)
      }
      this.db.prepare(`
        UPDATE roles
        SET name = ?, description = ?, permissions = ?, updated_at = ?, version = version + 1
        WHERE id = ?
      `).run(
        nextName ?? row.name,
        hasDescription ? nextDescription : row.description,
        nextPermissions ? JSON.stringify(nextPermissions) : row.permissions,
        now,
        roleId,
      )
      return this.getRole(roleId)!
    }).immediate()
  }

  /** 删除角色；内置 admin 与仍有绑定用户的角色拒绝删除。 */
  deleteRole(roleId: string, expectedRevision?: string): void {
    if (roleId === ADMIN_ROLE_ID) {
      throw rbacError(GATEWAY_ERROR_CODES.ROLE_ADMIN_PROTECTED, '内置管理员角色不可删除')
    }
    this.db.transaction(() => {
      const row = this.db.prepare('SELECT id, version FROM roles WHERE id = ?').get(roleId) as { id: string; version: number } | undefined
      if (!row) throw rbacError(GATEWAY_ERROR_CODES.ROLE_NOT_FOUND, `角色不存在: ${roleId}`)
      if (expectedRevision !== undefined) {
        const expectedVersion = parsePositiveVersion(expectedRevision)
        if (expectedVersion === null || row.version !== expectedVersion) {
          throw resourceVersionConflict('角色已被其他操作修改，请刷新后重试', String(row.version))
        }
      }
      const bound = (this.db.prepare('SELECT count(*) AS total FROM user_roles WHERE role_id = ?').get(roleId) as { total: number }).total
      if (bound > 0) {
        throw rbacError(GATEWAY_ERROR_CODES.ROLE_IN_USE, `该角色仍被 ${bound} 名用户使用，请先调整用户角色后再删除`)
      }
      this.db.prepare('DELETE FROM roles WHERE id = ?').run(roleId)
    }).immediate()
  }

  /** 列出所有内置用户及其角色摘要。 */
  listUsers(): UserView[] {
    const rows = this.db.prepare(`
      SELECT
        id,
        username,
        nickname,
        password_hash AS passwordHash,
        status,
        token_version AS tokenVersion,
        last_login_at AS lastLoginAt,
        created_at AS createdAt,
        updated_at AS updatedAt,
        version
      FROM users
      ORDER BY created_at ASC, id ASC
    `).all() as UserRow[]
    const roleMap = this.loadUserRoleMap()
    return rows.map((row) => this.mapUser(row, roleMap.get(row.id) ?? []))
  }

  /** 查询单个用户视图；不存在返回 null。 */
  getUser(userId: string): UserView | null {
    const row = this.selectUserRow(userId)
    if (!row) return null
    return this.mapUser(row, this.loadRolesForUser(row.id))
  }

  /** 按登录用户名（自动转小写）读取内部认证记录；不存在返回 null。 */
  findAuthRecordByUsername(username: string): StoredAuthUser | null {
    const normalized = username.trim().toLowerCase()
    if (!normalized) return null
    const row = this.db.prepare(`
      SELECT
        id,
        username,
        nickname,
        password_hash AS passwordHash,
        status,
        token_version AS tokenVersion,
        version
      FROM users
      WHERE username = ?
      LIMIT 1
    `).get(normalized) as StoredAuthUser | undefined
    return row ?? null
  }

  /** 按用户 ID 读取内部认证记录；不存在返回 null。 */
  getAuthRecordById(userId: string): StoredAuthUser | null {
    const row = this.db.prepare(`
      SELECT
        id,
        username,
        nickname,
        password_hash AS passwordHash,
        status,
        token_version AS tokenVersion,
        version
      FROM users
      WHERE id = ?
    `).get(userId) as StoredAuthUser | undefined
    return row ?? null
  }

  /** 为已认证用户组装最新的身份与权限并集；用户不存在或被禁用返回 null。 */
  getActivePrincipal(userId: string): AuthPrincipalView | null {
    const row = this.selectUserRow(userId)
    if (!row || row.status !== 'active') return null
    const roleRows = this.db.prepare(`
      SELECT r.id, r.name, r.permissions
      FROM user_roles ur
      INNER JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ?
      ORDER BY CASE WHEN r.id = ? THEN 0 ELSE 1 END, r.name ASC, r.id ASC
    `).all(userId, ADMIN_ROLE_ID) as { id: string; name: string; permissions: string }[]

    const isAdmin = roleRows.some((role) => role.id === ADMIN_ROLE_ID)
    const permissions = new Set<PermissionCode>()
    if (isAdmin) {
      for (const code of ALL_PERMISSION_CODES) permissions.add(code)
    } else {
      for (const role of roleRows) {
        for (const code of parseStoredPermissions(role.id, role.permissions)) {
          permissions.add(code)
        }
      }
    }
    return {
      kind: 'user',
      userId: row.id,
      username: row.username,
      nickname: row.nickname,
      isAdmin,
      roles: roleRows.map((role) => ({ id: role.id, name: role.name })),
      permissions: [...permissions],
    }
  }

  /** 初始化首个管理员账号；仅在当前无任何用户时允许，自动生成用户 ID 并绑定 admin 角色。 */
  bootstrapAdmin(input: { username: string; nickname: string }, passwordHash: string): { user: UserView; tokenVersion: number } {
    this.validateUserProfile(input.username, input.nickname)
    const nickname = input.nickname.trim()
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      if (this.hasUsers()) {
        throw rbacError(GATEWAY_ERROR_CODES.AUTH_ALREADY_INITIALIZED, '用户管理已经初始化，无法重复初始化')
      }
      this.ensureDefaultRoles()
      const userId = this.allocateUserId()
      this.db.prepare(`
        INSERT INTO users (id, username, nickname, password_hash, status, token_version, last_login_at, created_at, updated_at, version)
        VALUES (?, ?, ?, ?, 'active', 1, ?, ?, ?, 1)
      `).run(userId, input.username, nickname, passwordHash, now, now, now)
      this.db.prepare(`
        INSERT INTO user_roles (user_id, role_id, assigned_at) VALUES (?, ?, ?)
      `).run(userId, ADMIN_ROLE_ID, now)
      return { user: this.getUser(userId)!, tokenVersion: 1 }
    }).immediate()
  }

  /** 创建新用户并绑定指定角色；自动生成用户 ID 并校验用户名全局唯一。 */
  createUser(input: Omit<CreateUserInput, 'password'>, passwordHash: string): UserView {
    this.validateUserProfile(input.username, input.nickname)
    const nickname = input.nickname.trim()
    const status = input.status === undefined ? 'active' : normalizeUserStatus(input.status)
    const roleIds = normalizeRoleIds(input.roleIds)
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      this.assertUsernameAvailable(input.username, undefined)
      this.assertRolesExist(roleIds)
      const userId = this.allocateUserId()
      this.db.prepare(`
        INSERT INTO users (id, username, nickname, password_hash, status, token_version, last_login_at, created_at, updated_at, version)
        VALUES (?, ?, ?, ?, ?, 1, NULL, ?, ?, 1)
      `).run(userId, input.username, nickname, passwordHash, status, now, now)
      const insertRole = this.db.prepare('INSERT INTO user_roles (user_id, role_id, assigned_at) VALUES (?, ?, ?)')
      for (const roleId of roleIds) {
        insertRole.run(userId, roleId, now)
      }
      return this.getUser(userId)!
    }).immediate()
  }

  /**
   * 更新用户用户名、昵称、启用状态或角色分配。
   * 仅修改资料或角色递增乐观锁 version，不踢用户下线；禁用用户同事务递增 token_version 立即作废旧 JWT。
   */
  updateUser(userId: string, input: UpdateUserInput, expectedRevision?: string): UserView {
    const hasUsername = input.username !== undefined
    const hasNickname = input.nickname !== undefined
    const hasStatus = input.status !== undefined
    const hasRoleIds = input.roleIds !== undefined
    if (!hasUsername && !hasNickname && !hasStatus && !hasRoleIds) {
      throw rbacError('INVALID_ARGUMENTS', '至少提供一个可更新的用户字段')
    }
    if (hasUsername && !isValidUsername(input.username)) {
      throw rbacError('INVALID_ARGUMENTS', '用户名仅允许小写字母和数字，长度 2–32 个字符，且不能使用保留名')
    }
    if (hasNickname && !isValidNickname(input.nickname)) {
      throw rbacError('INVALID_ARGUMENTS', '昵称长度需在 1 到 32 个字符之间，且不能包含控制字符、尖括号或连续多空格')
    }
    const nextStatus = hasStatus ? normalizeUserStatus(input.status) : undefined
    const nextRoleIds = hasRoleIds ? normalizeRoleIds(input.roleIds) : undefined
    const now = new Date().toISOString()

    return this.db.transaction(() => {
      const row = this.selectUserRow(userId)
      if (!row) throw rbacError(GATEWAY_ERROR_CODES.USER_NOT_FOUND, `用户不存在: ${userId}`)
      if (expectedRevision !== undefined) {
        const expectedVersion = parsePositiveVersion(expectedRevision)
        if (expectedVersion === null || row.version !== expectedVersion) {
          throw resourceVersionConflict('用户已被其他操作修改，请刷新后重试', String(row.version))
        }
      }

      const finalUsername = input.username ?? row.username
      const finalNickname = hasNickname ? input.nickname!.trim() : row.nickname
      const finalStatus = nextStatus ?? row.status
      const currentRoles = this.loadRolesForUser(userId).map((item) => item.id)
      const finalRoleIds = nextRoleIds ?? currentRoles

      if (hasUsername && finalUsername !== row.username) {
        this.assertUsernameAvailable(finalUsername, row.id)
      }
      if (nextRoleIds) {
        this.assertRolesExist(nextRoleIds)
      }

      const wasActiveAdmin = row.status === 'active' && currentRoles.includes(ADMIN_ROLE_ID)
      const willBeActiveAdmin = finalStatus === 'active' && finalRoleIds.includes(ADMIN_ROLE_ID)
      if (wasActiveAdmin && !willBeActiveAdmin) {
        this.assertOtherActiveAdminExists(userId)
      }

      const bumpTokenVersion = row.status === 'active' && finalStatus === 'disabled' ? 1 : 0
      this.db.prepare(`
        UPDATE users
        SET username = ?, nickname = ?, status = ?, token_version = token_version + ?, updated_at = ?, version = version + 1
        WHERE id = ?
      `).run(finalUsername, finalNickname, finalStatus, bumpTokenVersion, now, userId)

      if (nextRoleIds) {
        this.db.prepare('DELETE FROM user_roles WHERE user_id = ?').run(userId)
        const insertRole = this.db.prepare('INSERT INTO user_roles (user_id, role_id, assigned_at) VALUES (?, ?, ?)')
        for (const roleId of nextRoleIds) {
          insertRole.run(userId, roleId, now)
        }
      }
      return this.getUser(userId)!
    }).immediate()
  }

  /** 更新密码哈希并递增 token_version，返回新的 token_version。 */
  updatePassword(userId: string, passwordHash: string): { user: UserView; tokenVersion: number } {
    const now = new Date().toISOString()
    return this.db.transaction(() => {
      const row = this.selectUserRow(userId)
      if (!row) throw rbacError(GATEWAY_ERROR_CODES.USER_NOT_FOUND, `用户不存在: ${userId}`)
      const nextTokenVersion = row.tokenVersion + 1
      this.db.prepare(`
        UPDATE users
        SET password_hash = ?, token_version = ?, updated_at = ?, version = version + 1
        WHERE id = ?
      `).run(passwordHash, nextTokenVersion, now, userId)
      return { user: this.getUser(userId)!, tokenVersion: nextTokenVersion }
    }).immediate()
  }

  /** 递增 token_version，立即使该用户全部已签发 JWT 失效。 */
  revokeUserTokens(userId: string): UserView {
    const now = new Date().toISOString()
    return this.db.transaction(() => {
      const row = this.selectUserRow(userId)
      if (!row) throw rbacError(GATEWAY_ERROR_CODES.USER_NOT_FOUND, `用户不存在: ${userId}`)
      this.db.prepare(`
        UPDATE users
        SET token_version = token_version + 1, updated_at = ?, version = version + 1
        WHERE id = ?
      `).run(now, userId)
      return this.getUser(userId)!
    }).immediate()
  }

  /** 删除用户；保护最后一位活跃管理员。 */
  deleteUser(userId: string, expectedRevision?: string): void {
    this.db.transaction(() => {
      const row = this.selectUserRow(userId)
      if (!row) throw rbacError(GATEWAY_ERROR_CODES.USER_NOT_FOUND, `用户不存在: ${userId}`)
      if (expectedRevision !== undefined) {
        const expectedVersion = parsePositiveVersion(expectedRevision)
        if (expectedVersion === null || row.version !== expectedVersion) {
          throw resourceVersionConflict('用户已被其他操作修改，请刷新后重试', String(row.version))
        }
      }
      const currentRoles = this.loadRolesForUser(userId).map((item) => item.id)
      if (row.status === 'active' && currentRoles.includes(ADMIN_ROLE_ID)) {
        this.assertOtherActiveAdminExists(userId)
      }
      this.db.prepare('DELETE FROM users WHERE id = ?').run(userId)
    }).immediate()
  }

  /** 记录最近登录时间，不递增乐观锁 version。 */
  touchLastLogin(userId: string): void {
    const now = new Date().toISOString()
    this.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(now, userId)
  }

  private allocateUserId(): string {
    const check = this.db.prepare('SELECT 1 FROM users WHERE id = ? LIMIT 1')
    for (let attempt = 0; attempt < USER_ID_MAX_GENERATION_ATTEMPTS; attempt += 1) {
      const candidate = generateUserId()
      if (!check.get(candidate)) return candidate
    }
    throw rbacError(GATEWAY_ERROR_CODES.USER_ID_CONFLICT, '无法分配唯一用户 ID，请稍后重试')
  }

  private validateUserProfile(username: unknown, nickname: unknown): void {
    if (!isValidUsername(username)) {
      throw rbacError('INVALID_ARGUMENTS', '用户名仅允许小写字母和数字，长度 2–32 个字符，且不能使用保留名')
    }
    if (!isValidNickname(nickname)) {
      throw rbacError('INVALID_ARGUMENTS', '昵称长度需在 1 到 32 个字符之间，且不能包含控制字符、尖括号或连续多空格')
    }
  }

  private assertUsernameAvailable(username: string, ignoreUserId: string | undefined): void {
    const usernameConflict = ignoreUserId === undefined
      ? this.db.prepare('SELECT id FROM users WHERE username = ? LIMIT 1').get(username)
      : this.db.prepare('SELECT id FROM users WHERE username = ? AND id != ? LIMIT 1').get(username, ignoreUserId)
    if (usernameConflict) {
      throw rbacError(GATEWAY_ERROR_CODES.USERNAME_CONFLICT, `用户名已被占用: ${username}`)
    }
  }

  private assertRolesExist(roleIds: readonly string[]): void {
    const check = this.db.prepare('SELECT id FROM roles WHERE id = ?')
    for (const roleId of roleIds) {
      if (!check.get(roleId)) {
        throw rbacError(GATEWAY_ERROR_CODES.ROLE_NOT_FOUND, `角色不存在: ${roleId}`)
      }
    }
  }

  private assertOtherActiveAdminExists(excludeUserId: string): void {
    const count = (this.db.prepare(`
      SELECT count(DISTINCT u.id) AS total
      FROM users u
      INNER JOIN user_roles ur ON ur.user_id = u.id
      WHERE u.status = 'active' AND ur.role_id = ? AND u.id != ?
    `).get(ADMIN_ROLE_ID, excludeUserId) as { total: number }).total
    if (count === 0) {
      throw rbacError(GATEWAY_ERROR_CODES.LAST_ADMIN_PROTECTED, '至少需要保留一名启用状态的管理员账号')
    }
  }

  private selectUserRow(userId: string): UserRow | undefined {
    return this.db.prepare(`
      SELECT
        id,
        username,
        nickname,
        password_hash AS passwordHash,
        status,
        token_version AS tokenVersion,
        last_login_at AS lastLoginAt,
        created_at AS createdAt,
        updated_at AS updatedAt,
        version
      FROM users
      WHERE id = ?
    `).get(userId) as UserRow | undefined
  }

  private loadRolesForUser(userId: string): RoleSummary[] {
    return this.db.prepare(`
      SELECT r.id, r.name
      FROM user_roles ur
      INNER JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = ?
      ORDER BY CASE WHEN r.id = ? THEN 0 ELSE 1 END, r.name ASC, r.id ASC
    `).all(userId, ADMIN_ROLE_ID) as RoleSummary[]
  }

  private loadUserRoleMap(): Map<string, RoleSummary[]> {
    const rows = this.db.prepare(`
      SELECT ur.user_id AS userId, r.id, r.name
      FROM user_roles ur
      INNER JOIN roles r ON r.id = ur.role_id
      ORDER BY CASE WHEN r.id = ? THEN 0 ELSE 1 END, r.name ASC, r.id ASC
    `).all(ADMIN_ROLE_ID) as { userId: string; id: string; name: string }[]
    const result = new Map<string, RoleSummary[]>()
    for (const row of rows) {
      let list = result.get(row.userId)
      if (!list) {
        list = []
        result.set(row.userId, list)
      }
      list.push({ id: row.id, name: row.name })
    }
    return result
  }

  private mapRole(row: RoleRow, userCount: number): RoleView {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      permissions: parseStoredPermissions(row.id, row.permissions),
      userCount,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      revision: String(row.version),
    }
  }

  private mapUser(row: UserRow, roles: readonly RoleSummary[]): UserView {
    return {
      id: row.id,
      username: row.username,
      nickname: row.nickname,
      status: row.status,
      roleIds: roles.map((item) => item.id),
      roles,
      lastLoginAt: row.lastLoginAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      revision: String(row.version),
    }
  }
}
