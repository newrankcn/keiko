import { describe, expect, it } from 'vitest'
import type { AuthPrincipalView } from '@keiko/protocol/gateway'
import {
  USER_AVATAR_TONES,
  getPrincipalDisplayMeta,
  getUserAvatarInitial,
  getUserAvatarTone,
} from '../src/features/auth/UserAvatar.js'

describe('UserAvatar helpers', () => {
  it('extracts first grapheme cleanly across Latin, CJK, emoji, and empty inputs', () => {
    expect(getUserAvatarInitial('javed deng')).toBe('j')
    expect(getUserAvatarInitial('  Alice  ')).toBe('A')
    expect(getUserAvatarInitial('管理员')).toBe('管')
    expect(getUserAvatarInitial('🛡️ 守护者')).toBe('🛡️')
    expect(getUserAvatarInitial('   ', 'dev01')).toBe('d')
    expect(getUserAvatarInitial('', '')).toBe('K')
  })

  it('maps user seeds deterministically into curated avatar tones', () => {
    const first = getUserAvatarTone('usr_abc123456789')
    const second = getUserAvatarTone('USR_ABC123456789')
    expect(first).toBe(second)
    expect(USER_AVATAR_TONES).toContain(first)
    expect(getUserAvatarTone('')).toBe(USER_AVATAR_TONES[0])
  })

  it('builds consistent title and subtitle for RBAC users, standalone mode, and emergency gateway token', () => {
    const standalonePrincipal: AuthPrincipalView = {
      kind: 'gateway-token',
      userId: 'system:gateway',
      username: 'gateway-token',
      nickname: 'Gateway Token',
      isAdmin: true,
      roles: [{ id: 'admin', name: '管理员' }],
      permissions: [],
    }
    expect(getPrincipalDisplayMeta(standalonePrincipal, false)).toEqual({
      title: '单机模式',
      subtitle: 'Gateway Token',
    })
    expect(getPrincipalDisplayMeta(standalonePrincipal, true)).toEqual({
      title: 'Gateway Token',
      subtitle: '管理员',
    })

    const singleRoleUser: AuthPrincipalView = {
      kind: 'user',
      userId: 'usr_a1b2c3d4e5f6',
      username: 'javed',
      nickname: 'javed deng',
      isAdmin: true,
      roles: [{ id: 'admin', name: '管理员' }],
      permissions: [],
    }
    expect(getPrincipalDisplayMeta(singleRoleUser, true)).toEqual({
      title: 'javed deng',
      subtitle: '管理员',
    })

    const multiRoleUser: AuthPrincipalView = {
      ...singleRoleUser,
      isAdmin: false,
      roles: [
        { id: 'member', name: '普通成员' },
        { id: 'reviewer', name: '审批员' },
      ],
    }
    expect(getPrincipalDisplayMeta(multiRoleUser, true)).toEqual({
      title: 'javed deng',
      subtitle: '普通成员 +1',
    })

    const noRoleUser: AuthPrincipalView = {
      ...singleRoleUser,
      isAdmin: false,
      roles: [],
    }
    expect(getPrincipalDisplayMeta(noRoleUser, true)).toEqual({
      title: 'javed deng',
      subtitle: '@javed',
    })
  })
})
