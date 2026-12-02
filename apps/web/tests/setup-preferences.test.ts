import { describe, expect, it, vi } from 'vitest'

vi.mock('../src/models/gateway/api.js', () => ({
  getGatewayInstanceId: () => undefined,
}))

import {
  loadDesktopPreferences,
  rememberSetupSkipped,
  type DesktopPreferenceStorage,
} from '../src/models/gateway/desktop-preferences.js'

function createMemoryStorage(): DesktopPreferenceStorage {
  const data = new Map<string, string>()
  return {
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value)
    },
  }
}

describe('setupSkipped per-instance preferences', () => {
  it('isolates setupSkipped per instanceId so new instances still default to /setup', () => {
    const storage = createMemoryStorage()

    expect(loadDesktopPreferences(storage, 'inst-existing').setupSkipped).toBeUndefined()

    rememberSetupSkipped(true, storage, 'inst-existing')
    expect(loadDesktopPreferences(storage, 'inst-existing').setupSkipped).toBe(true)

    // 后续全新实例拥有不同 instanceId，不应受到旧实例跳过偏好的影响
    expect(loadDesktopPreferences(storage, 'inst-brand-new').setupSkipped).toBeUndefined()

    rememberSetupSkipped(false, storage, 'inst-existing')
    expect(loadDesktopPreferences(storage, 'inst-existing').setupSkipped).toBeUndefined()
  })
})
