import { describe, expect, it } from 'vitest'
import {
  ADMIN_ROLE_ID,
  ALL_PERMISSION_CODES,
  GATEWAY_ERROR_CODES,
  GATEWAY_HTTP_ERRORS,
  RBAC_PERMISSIONS,
  RBAC_PERMISSION_GROUPS,
  getGatewayHttpError,
  isPermissionCode,
  isValidRbacIdentifier,
  isValidRbacNickname,
  isValidRbacPassword,
  isValidUserId,
  isValidUsername,
  parseGatewayAccessSettings,
} from '../src/gateway/index.js'

describe('RBAC protocol contracts', () => {
  it('exposes 14 unique permission codes grouped into workbench and settings', () => {
    expect(ADMIN_ROLE_ID).toBe('admin')
    expect(RBAC_PERMISSIONS).toHaveLength(14)
    expect(new Set(ALL_PERMISSION_CODES).size).toBe(14)
    const groupIds = new Set(RBAC_PERMISSION_GROUPS.map((group) => group.id))
    for (const item of RBAC_PERMISSIONS) {
      expect(groupIds.has(item.group)).toBe(true)
      expect(isPermissionCode(item.code)).toBe(true)
    }
    expect(isPermissionCode('unknown:perm')).toBe(false)
    expect(isPermissionCode(null)).toBe(false)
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

    expect(isValidRbacIdentifier('role_dev-1.v2')).toBe(true)
    expect(isValidRbacIdentifier('Admin')).toBe(false)
    expect(isValidRbacIdentifier('_bad')).toBe(false)

    expect(isValidRbacNickname('张三')).toBe(true)
    expect(isValidRbacNickname('研发一号 🚀')).toBe(true)
    expect(isValidRbacNickname('👨‍👩‍👧‍👦'.repeat(32))).toBe(false)
    expect(isValidRbacNickname('👨‍👩‍👧‍👦 张三 👩‍💻')).toBe(true)
    expect(isValidRbacNickname('中'.repeat(32))).toBe(true)
    expect(isValidRbacNickname('中'.repeat(33))).toBe(false)
    expect(isValidRbacNickname('   ')).toBe(false)
    expect(isValidRbacNickname('bad\nname')).toBe(false)
    expect(isValidRbacNickname('a  b')).toBe(false)
    expect(isValidRbacNickname('a\u00a0b')).toBe(false)
    expect(isValidRbacNickname('<script>')).toBe(false)
    expect(isValidRbacNickname('bad\u202ename')).toBe(false)
    expect(isValidRbacNickname('\u200b')).toBe(false)
    expect(isValidRbacNickname('\u200d')).toBe(false)

    expect(isValidRbacPassword('12345678')).toBe(true)
    expect(isValidRbacPassword('1234567')).toBe(false)
    expect(isValidRbacPassword('        ')).toBe(false)
    expect(isValidRbacPassword('pass\u0000word')).toBe(false)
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
})
