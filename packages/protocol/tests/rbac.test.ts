import { describe, expect, it } from 'vitest'
import {
  ADMIN_ROLE_ID,
  ALL_PERMISSION_CODES,
  DEFAULT_MEMBER_PERMISSIONS,
  EXTENSION_GRANTABLE_PERMISSION_CODES,
  GATEWAY_ERROR_CODES,
  GATEWAY_HTTP_ERRORS,
  PERMISSIONS,
  PERMISSION_GROUPS,
  getGatewayHttpError,
  isPermissionCode,
  isValidNickname,
  isValidPassword,
  isValidRoleId,
  isValidUserId,
  isValidUsername,
  parseGatewayAccessSettings,
} from '../src/gateway/index.js'
import {
  EXTENSION_API_VERSION,
  EXTENSION_ENFORCE_PERMISSIONS,
  EXTENSION_OPERATIONS,
  EXTENSION_PERMISSIONS,
  hasExtensionOperationPermission,
  isAcceptedExtensionPermission,
  isExtensionPermission,
  normalizeExtensionPermissions,
  validateExtensionPackage,
  validateExtensionRecord,
} from '../src/extension/host.js'

describe('Auth & permission protocol contracts', () => {
  it('exposes 21 unique permission codes grouped into workbench and settings', () => {
    expect(ADMIN_ROLE_ID).toBe('admin')
    expect(PERMISSIONS).toHaveLength(21)
    expect(new Set(ALL_PERMISSION_CODES).size).toBe(21)
    expect(isPermissionCode('automation:manage')).toBe(true)
    expect(DEFAULT_MEMBER_PERMISSIONS).not.toContain('automation:manage')
    expect(EXTENSION_GRANTABLE_PERMISSION_CODES).not.toContain('automation:manage')
    expect(isAcceptedExtensionPermission('automation:manage')).toBe(false)
    expect(isPermissionCode('project:write')).toBe(true)
    expect(isPermissionCode('file_manager:read')).toBe(true)
    expect(isPermissionCode('file_manager:write')).toBe(true)
    expect(isPermissionCode('workspace:write')).toBe(false)
    expect(isPermissionCode('git:write')).toBe(true)
    expect(isPermissionCode('agent:manage')).toBe(true)
    expect(isPermissionCode('provider:manage')).toBe(true)
    expect(isPermissionCode('channel:manage')).toBe(true)
    expect(isPermissionCode('channel:reply')).toBe(true)
    expect(DEFAULT_MEMBER_PERMISSIONS).not.toContain('channel:reply')
    expect(isAcceptedExtensionPermission('channel:reply')).toBe(false)
    expect(isPermissionCode('extension:manage')).toBe(true)
    expect(isPermissionCode('user:manage')).toBe(true)
    expect(isPermissionCode('role:manage')).toBe(true)
    expect(isPermissionCode('rbac:manage')).toBe(false)
    expect(DEFAULT_MEMBER_PERMISSIONS).toContain('project:write')
    expect(DEFAULT_MEMBER_PERMISSIONS).toContain('git:write')
    expect(DEFAULT_MEMBER_PERMISSIONS).not.toContain('file_manager:read')
    expect(DEFAULT_MEMBER_PERMISSIONS).not.toContain('file_manager:write')
    const groupIds = new Set(PERMISSION_GROUPS.map((group) => group.id))
    for (const item of PERMISSIONS) {
      expect(groupIds.has(item.group)).toBe(true)
      expect(isPermissionCode(item.code)).toBe(true)
    }
    expect(isPermissionCode('unknown:perm')).toBe(false)
    expect(isPermissionCode(null)).toBe(false)
  })

  it('requires explicit browser permissions and never grants them to extensions', () => {
    const codes = ['browser:view', 'browser:operate'] as const
    for (const code of codes) {
      expect(isPermissionCode(code)).toBe(true)
      expect(DEFAULT_MEMBER_PERMISSIONS).not.toContain(code)
      expect(EXTENSION_GRANTABLE_PERMISSION_CODES).not.toContain(code)
      expect(isAcceptedExtensionPermission(code)).toBe(false)
    }
    expect(PERMISSIONS.find(item => item.code === 'browser:operate')).toMatchObject({ group: 'workbench', highRisk: true })
  })

  it('validates userId, username, role identifier, emoji-friendly nickname, and password baselines', () => {
    expect(isValidUserId('usr_a1b2c3d4e5f6')).toBe(true)
    expect(isValidUserId('usr_0123456789ab')).toBe(true)
    expect(isValidUserId('usr_short')).toBe(false)
    expect(isValidUserId('usr_A1b2c3d4e5f6')).toBe(false)
    expect(isValidUserId('admin')).toBe(false)

    expect(isValidUsername('admin')).toBe(true)
    expect(isValidUsername('ab')).toBe(true)
    expect(isValidUsername('10086')).toBe(true)
    expect(isValidUsername('dev01')).toBe(true)
    expect(isValidUsername('a'.repeat(32))).toBe(true)
    expect(isValidUsername('a')).toBe(false)
    expect(isValidUsername('a'.repeat(33))).toBe(false)
    expect(isValidUsername('Admin')).toBe(false)
    expect(isValidUsername('dev_01')).toBe(false)
    expect(isValidUsername('dev.01')).toBe(false)
    expect(isValidUsername('dev-01')).toBe(false)
    expect(isValidUsername('system')).toBe(false)

    expect(isValidRoleId('role_dev-1.v2')).toBe(true)
    expect(isValidRoleId('Admin')).toBe(false)
    expect(isValidRoleId('_bad')).toBe(false)

    expect(isValidNickname('张三')).toBe(true)
    expect(isValidNickname('研发一号 🚀')).toBe(true)
    expect(isValidNickname('👨‍👩‍👧‍👦'.repeat(32))).toBe(false)
    expect(isValidNickname('👨‍👩‍👧‍👦 张三 👩‍💻')).toBe(true)
    expect(isValidNickname('中'.repeat(32))).toBe(true)
    expect(isValidNickname('中'.repeat(33))).toBe(false)
    expect(isValidNickname('   ')).toBe(false)
    expect(isValidNickname('bad\nname')).toBe(false)
    expect(isValidNickname('a  b')).toBe(false)
    expect(isValidNickname('a\u00a0b')).toBe(false)
    expect(isValidNickname('<script>')).toBe(false)
    expect(isValidNickname('bad\u202ename')).toBe(false)
    expect(isValidNickname('\u200b')).toBe(false)
    expect(isValidNickname('\u200d')).toBe(false)

    expect(isValidPassword('12345678')).toBe(true)
    expect(isValidPassword('1234567')).toBe(false)
    expect(isValidPassword('        ')).toBe(false)
    expect(isValidPassword('pass\u0000word')).toBe(false)
  })

  it('parses gateway.auth settings strictly', () => {
    expect(parseGatewayAccessSettings({
      auth: { allowGatewayTokenWebLogin: false, sessionTtlHours: 24 },
    })).toEqual({
      auth: { allowGatewayTokenWebLogin: false, sessionTtlHours: 24 },
    })

    expect(() => parseGatewayAccessSettings({ auth: { sessionTtlHours: 0 } })).toThrow(TypeError)
    expect(() => parseGatewayAccessSettings({ auth: { sessionTtlHours: 721 } })).toThrow(TypeError)
    expect(() => parseGatewayAccessSettings({ auth: { allowGatewayTokenWebLogin: 'yes' } })).toThrow(TypeError)
    expect(() => parseGatewayAccessSettings({ auth: { unknown: true } })).toThrow(TypeError)
  })

  it('registers RBAC error codes in the 52300-52399 range', () => {
    expect(getGatewayHttpError(GATEWAY_ERROR_CODES.PERMISSION_DENIED)).toEqual(GATEWAY_HTTP_ERRORS.PERMISSION_DENIED)
    expect(GATEWAY_HTTP_ERRORS.PERMISSION_DENIED.code).toBe(52301)
    expect(GATEWAY_HTTP_ERRORS.PERMISSION_DENIED.status).toBe(403)
    expect(GATEWAY_HTTP_ERRORS.AUTH_INVALID_CREDENTIALS.status).toBe(401)
    expect(GATEWAY_HTTP_ERRORS.LAST_ADMIN_PROTECTED.status).toBe(409)
  })

  it('derives extension permissions from RBAC whitelist, enforces by default, and keeps legacy alias compatibility', () => {
    expect(EXTENSION_ENFORCE_PERMISSIONS).toBe(true)
    expect(EXTENSION_PERMISSIONS).toEqual(EXTENSION_GRANTABLE_PERMISSION_CODES)
    expect(EXTENSION_PERMISSIONS).toEqual([
      'chat:write',
      'chat:approve',
      'chat:full_access',
      'project:write',
      'agent:manage',
      'provider:manage',
      'mcp:manage',
      'channel:manage',
      'memory:manage',
    ])

    for (const forbidden of [
      'file_manager:read',
      'file_manager:write',
      'git:write',
      'extension:manage',
      'vault:manage',
      'system:manage',
      'user:manage',
      'role:manage',
    ]) {
      expect(isExtensionPermission(forbidden)).toBe(false)
      expect(isAcceptedExtensionPermission(forbidden)).toBe(false)
    }

    expect(isExtensionPermission('agent:manage')).toBe(true)
    expect(isExtensionPermission('agents.write')).toBe(false)
    expect(isAcceptedExtensionPermission('agents.write')).toBe(true)
    expect(isAcceptedExtensionPermission('gateway.read')).toBe(true)

    expect(normalizeExtensionPermissions(['agents.read', 'agents.write', 'agent:manage', 'gateway.read'])).toEqual([
      'agent:manage',
    ])
    expect(hasExtensionOperationPermission(['agents.write'], ['agent:manage'], 'agent:manage')).toBe(true)
    expect(hasExtensionOperationPermission(['project:write'], ['project:write'], ['chat:write', 'project:write', 'agent:manage'])).toBe(true)
    expect(hasExtensionOperationPermission([], [], null)).toBe(true)

    expect(EXTENSION_OPERATIONS['gateway.getStatus'].permission).toBeNull()
    expect(EXTENSION_OPERATIONS['agents.list'].permission).toBeNull()
    expect(EXTENSION_OPERATIONS['agents.create'].permission).toBe('agent:manage')
    expect(EXTENSION_OPERATIONS['sessions.create'].permission).toBe('chat:write')
    expect(EXTENSION_OPERATIONS['approvals.resolve'].permission).toBe('chat:approve')
    expect(EXTENSION_OPERATIONS['projects.create'].permission).toBe('project:write')
    expect(EXTENSION_OPERATIONS['worktrees.create'].permission).toBe('project:write')
    expect(EXTENSION_OPERATIONS['workspace.pickDirectory'].permission).toEqual(['chat:write', 'project:write', 'agent:manage'])
    expect(EXTENSION_OPERATIONS['models.create'].permission).toBe('provider:manage')
    expect(EXTENSION_OPERATIONS['mcp.servers.create'].permission).toBe('mcp:manage')
    expect(EXTENSION_OPERATIONS['memory.getInfo'].permission).toBe('memory:manage')
    expect(EXTENSION_OPERATIONS['channels.accounts.list'].permission).toBe('channel:manage')

    const basePkg = {
      name: '@example/perm-check',
      version: '1.0.0',
      type: 'module',
      engines: { keiko: '>=0.2.0 <0.3.0' },
      exports: { '.': './host.js' },
      keiko: {
        manifestVersion: 1,
        api: `^${EXTENSION_API_VERSION}`,
      },
    }

    expect(() => validateExtensionPackage({
      ...basePkg,
      keiko: { ...basePkg.keiko, permissions: ['agent:manage', 'chat:write'] },
    })).not.toThrow()
    expect(() => validateExtensionPackage({
      ...basePkg,
      keiko: { ...basePkg.keiko, permissions: ['agents.read', 'agents.write'] },
    })).not.toThrow()
    expect(() => validateExtensionPackage({
      ...basePkg,
      keiko: { ...basePkg.keiko, permissions: ['user:manage'] },
    })).toThrow()
    expect(() => validateExtensionPackage({
      ...basePkg,
      keiko: { ...basePkg.keiko, permissions: ['extension:manage'] },
    })).toThrow()

    // 存量数据库记录允许保留旧权限名而不触发 STORAGE_CONSISTENCY_ERROR，但非白名单权限必须拒绝。
    const digest = 'a'.repeat(64)
    expect(() => validateExtensionRecord({
      extensionId: '@example/perm-check',
      version: '1.0.0',
      approvedDigests: [digest],
      installed: [{
        version: '1.0.0',
        digest,
        packageName: '@example/perm-check',
        package: { ...basePkg, keiko: { ...basePkg.keiko, permissions: ['projects.read'] } },
        publicFiles: [],
        installation: {
          source: { kind: 'local', path: '/tmp/ext.tgz' },
          packageIntegrity: 'sha512-test',
          dependencies: [],
          approvedPermissions: ['projects.read'],
        },
      }],
    })).not.toThrow()
  })
})
