import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { ADMIN_ROLE_ID, ALL_PERMISSION_CODES, GATEWAY_ERROR_CODES, isValidUserId } from '@keiko/protocol/gateway'
import { migrateStorage } from '../src/infrastructure/database/storage-initialization.js'
import { deriveJwtSecret, hashPassword, signJwt, verifyJwt, verifyPassword } from '../src/infrastructure/rbac/jwt.js'
import { RbacStore } from '../src/infrastructure/rbac/rbac-store.js'

function createTempDb(): { db: Database.Database; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keiko-rbac-store-'))
  const db = new Database(path.join(dir, 'keiko.sqlite'))
  migrateStorage(db, 'global')
  return { db, dir }
}

function captureCode(fn: () => unknown): string | undefined {
  try {
    fn()
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  }
}

describe('RbacStore & JWT', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.()
  })

  it('migrates global schema to user_version 6 and seeds admin/member/viewer roles', () => {
    const { db, dir } = createTempDb()
    cleanups.push(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }) })

    expect(db.pragma('user_version', { simple: true })).toBe(6)
    const store = new RbacStore(db)
    const roles = store.listRoles()
    expect(roles.map((role) => role.id)).toEqual([ADMIN_ROLE_ID, 'member', 'viewer'])
    expect(roles[0]!.permissions).toEqual(ALL_PERMISSION_CODES)
    expect(store.hasUsers()).toBe(false)
  })

  it('verifies scrypt password hashing and HS256 JWT tamper resistance', async () => {
    const hash = await hashPassword('StrongPass123!')
    expect(await verifyPassword('StrongPass123!', hash)).toBe(true)
    expect(await verifyPassword('WrongPass123!', hash)).toBe(false)

    const secret = deriveJwtSecret('test-gateway-token', 'inst-1')
    const { token } = signJwt({ sub: 'alice', ver: 1 }, secret, 3600)
    const verified = verifyJwt(token, secret)
    expect(verified?.sub).toBe('alice')
    expect(verified?.ver).toBe(1)

    // 手动篡改 JWT payload 中的 ver 为 2 必须验签失败
    const [header, payload, sig] = token.split('.')
    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8')), ver: 2 }),
    ).toString('base64url')
    expect(verifyJwt(`${header}.${tamperedPayload}.${sig}`, secret)).toBeNull()
  })

  it('generates usr_ userIds, enforces username/nickname rules, optimistic locking, and last-admin protection', async () => {
    const { db, dir } = createTempDb()
    cleanups.push(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }) })
    const store = new RbacStore(db)
    const hash = await hashPassword('AdminPass123!')

    const boot = store.bootstrapAdmin({ username: 'rootadmin', nickname: '系统管理员 🛡️' }, hash)
    expect(isValidUserId(boot.user.id)).toBe(true)
    expect(boot.user.username).toBe('rootadmin')
    expect(boot.user.nickname).toBe('系统管理员 🛡️')
    expect(boot.tokenVersion).toBe(1)

    // 不允许重复 bootstrap
    expect(captureCode(() => store.bootstrapAdmin({ username: 'u2', nickname: '二号' }, hash)))
      .toBe(GATEWAY_ERROR_CODES.AUTH_ALREADY_INITIALIZED)

    // 用户名仅允许 2-32 位小写字母与数字且禁用保留字 system
    expect(captureCode(() => store.createUser({ username: 'Alice', nickname: '张三', roleIds: ['member'] }, hash)))
      .toBe('INVALID_ARGUMENTS')
    expect(captureCode(() => store.createUser({ username: 'alice_01', nickname: '张三', roleIds: ['member'] }, hash)))
      .toBe('INVALID_ARGUMENTS')
    expect(captureCode(() => store.createUser({ username: 'a', nickname: '张三', roleIds: ['member'] }, hash)))
      .toBe('INVALID_ARGUMENTS')
    expect(captureCode(() => store.createUser({ username: 'system', nickname: '系统', roleIds: ['member'] }, hash)))
      .toBe('INVALID_ARGUMENTS')

    // 用户名唯一性冲突
    expect(captureCode(() => store.createUser({ username: 'rootadmin', nickname: '张三', roleIds: ['member'] }, hash)))
      .toBe(GATEWAY_ERROR_CODES.USERNAME_CONFLICT)

    // 保护最后一位活跃管理员
    expect(captureCode(() => store.updateUser(boot.user.id, { status: 'disabled' }, boot.user.revision)))
      .toBe(GATEWAY_ERROR_CODES.LAST_ADMIN_PROTECTED)
    expect(captureCode(() => store.updateUser(boot.user.id, { roleIds: ['member'] }, boot.user.revision)))
      .toBe(GATEWAY_ERROR_CODES.LAST_ADMIN_PROTECTED)
    expect(captureCode(() => store.deleteUser(boot.user.id, boot.user.revision)))
      .toBe(GATEWAY_ERROR_CODES.LAST_ADMIN_PROTECTED)

    // 允许纯数字用户名及与已有用户相同的带 Emoji nickname
    const alice = store.createUser({ username: '10086', nickname: '系统管理员 🛡️', roleIds: ['member'] }, hash)
    expect(isValidUserId(alice.id)).toBe(true)
    expect(alice.id).not.toBe(boot.user.id)
    expect(alice.nickname).toBe('系统管理员 🛡️')

    // 仅按 username 查询认证记录（传入 userId 必须返回 null）
    expect(store.findAuthRecordByUsername('10086')?.id).toBe(alice.id)
    expect(store.findAuthRecordByUsername(alice.id)).toBeNull()

    // 修改昵称递增乐观锁 version，不递增 token_version
    const renamed = store.updateUser(alice.id, { nickname: '爱丽丝 👩‍💻' }, alice.revision)
    expect(renamed.revision).toBe('2')
    expect(store.getAuthRecordById(alice.id)?.tokenVersion).toBe(1)

    // 旧 revision 触发乐观锁冲突
    expect(captureCode(() => store.updateUser(alice.id, { nickname: '冲突' }, alice.revision)))
      .toBe(GATEWAY_ERROR_CODES.RESOURCE_VERSION_CONFLICT)

    // 禁用用户递增 token_version
    const disabled = store.updateUser(alice.id, { status: 'disabled' }, renamed.revision)
    expect(disabled.status).toBe('disabled')
    expect(store.getAuthRecordById(alice.id)?.tokenVersion).toBe(2)

    // 内置 admin 不可修改权限或删除；在用角色不可删除
    expect(captureCode(() => store.updateRole(ADMIN_ROLE_ID, { permissions: [] }))).toBe(GATEWAY_ERROR_CODES.ROLE_ADMIN_PROTECTED)
    expect(captureCode(() => store.deleteRole(ADMIN_ROLE_ID))).toBe(GATEWAY_ERROR_CODES.ROLE_ADMIN_PROTECTED)
    expect(captureCode(() => store.deleteRole('member'))).toBe(GATEWAY_ERROR_CODES.ROLE_IN_USE)

    // 自定义角色创建与权限更新
    const qa = store.createRole({ name: '测试人员', description: 'QA', permissions: ['chat:write', 'chat:approve'] })
    expect(qa.permissions).toEqual(['chat:write', 'chat:approve'])
    const updatedQa = store.updateRole(qa.id, { permissions: ['chat:write'] }, qa.revision)
    expect(updatedQa.permissions).toEqual(['chat:write'])
    store.deleteRole(qa.id, updatedQa.revision)
    expect(store.getRole(qa.id)).toBeNull()
  })
})
