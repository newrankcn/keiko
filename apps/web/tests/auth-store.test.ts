import { afterEach, describe, expect, it } from 'vitest'
import {
  authStore,
  hasAnyPrincipalPermission,
  hasPrincipalPermission,
} from '../src/models/auth/auth-store.js'

describe('authStore permission helpers', () => {
  afterEach(() => {
    authStore.getState().clearAuth()
    authStore.getState().setAuthMode(null)
  })

  it('grants all permissions to admin principals and enforces granular codes for non-admins', () => {
    authStore.getState().setPrincipal({
      kind: 'user',
      userId: 'admin',
      username: 'admin',
      nickname: '管理员',
      isAdmin: true,
      roles: [{ id: 'admin', name: '管理员' }],
      permissions: [],
    })
    let state = authStore.getState()
    expect(hasPrincipalPermission(state.principal, state.permissions, 'user:manage')).toBe(true)
    expect(hasPrincipalPermission(state.principal, state.permissions, 'role:manage')).toBe(true)
    expect(hasPrincipalPermission(state.principal, state.permissions, 'chat:full_access')).toBe(true)

    authStore.getState().setPrincipal({
      kind: 'user',
      userId: 'u_dev',
      username: 'dev',
      nickname: '研发',
      isAdmin: false,
      roles: [{ id: 'member', name: '普通成员' }],
      permissions: ['chat:write', 'project:write'],
    })
    state = authStore.getState()
    expect(hasPrincipalPermission(state.principal, state.permissions, 'chat:write')).toBe(true)
    expect(hasPrincipalPermission(state.principal, state.permissions, 'chat:full_access')).toBe(false)
    expect(hasAnyPrincipalPermission(state.principal, state.permissions, ['role:manage', 'project:write'])).toBe(true)
    expect(hasAnyPrincipalPermission(state.principal, state.permissions, ['user:manage', 'system:manage'])).toBe(false)
  })
})
