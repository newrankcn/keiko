import { afterEach, describe, expect, it } from 'vitest'
import {
  broadcastAuthCleared,
  broadcastAuthUpdated,
  broadcastGatewayTokenWebLoginDisabled,
  matchesAuthSyncInstance,
  matchesGatewayInstanceTarget,
  subscribeAuthSync,
  subscribeGatewayTokenWebLoginDisabled,
} from '../src/models/auth/auth-policy-sync.js'

class FakeBroadcastChannel {
  static channels = new Map<string, Set<FakeBroadcastChannel>>()
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null

  constructor(readonly name: string) {
    let group = FakeBroadcastChannel.channels.get(name)
    if (!group) {
      group = new Set()
      FakeBroadcastChannel.channels.set(name, group)
    }
    group.add(this)
  }

  postMessage(data: unknown): void {
    const group = FakeBroadcastChannel.channels.get(this.name)
    if (!group) return
    for (const peer of group) {
      if (peer === this) continue
      peer.onmessage?.({ data } as MessageEvent<unknown>)
    }
  }

  close(): void {
    FakeBroadcastChannel.channels.get(this.name)?.delete(this)
  }
}

const originalBroadcastChannel = globalThis.BroadcastChannel

afterEach(() => {
  FakeBroadcastChannel.channels.clear()
  if (originalBroadcastChannel === undefined) {
    delete (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel
  } else {
    globalThis.BroadcastChannel = originalBroadcastChannel
  }
})

describe('auth-policy-sync cross-tab instance isolation', () => {
  it('matches only when both gatewayAddress and instanceId are identical', () => {
    const event = {
      type: 'gateway-token-web-login-disabled' as const,
      gatewayAddress: 'https://example.com/keiko-a',
      instanceId: 'inst-a',
    }

    expect(matchesGatewayInstanceTarget(event, {
      gatewayAddress: 'https://example.com/keiko-a',
      instanceId: 'inst-a',
    })).toBe(true)

    // 同源不同 basePath 的另一实例不得匹配
    expect(matchesGatewayInstanceTarget(event, {
      gatewayAddress: 'https://example.com/keiko-b',
      instanceId: 'inst-a',
    })).toBe(false)

    // 同一地址但不同持久 instanceId 的实例不得匹配
    expect(matchesGatewayInstanceTarget(event, {
      gatewayAddress: 'https://example.com/keiko-a',
      instanceId: 'inst-b',
    })).toBe(false)

    // 尚未绑定 instanceId 的标签页不得匹配
    expect(matchesGatewayInstanceTarget(event, {
      gatewayAddress: 'https://example.com/keiko-a',
      instanceId: undefined,
    })).toBe(false)
  })

  it('notifies only tabs connected to the exact same instance via BroadcastChannel', () => {
    ;(globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = FakeBroadcastChannel

    let sameInstanceHits = 0
    let otherPathHits = 0
    let otherInstanceIdHits = 0

    const unsubSame = subscribeGatewayTokenWebLoginDisabled(
      () => ({ gatewayAddress: 'https://example.com/keiko-a', instanceId: 'inst-a' }),
      () => { sameInstanceHits += 1 },
    )
    const unsubOtherPath = subscribeGatewayTokenWebLoginDisabled(
      () => ({ gatewayAddress: 'https://example.com/keiko-b', instanceId: 'inst-b' }),
      () => { otherPathHits += 1 },
    )
    const unsubOtherId = subscribeGatewayTokenWebLoginDisabled(
      () => ({ gatewayAddress: 'https://example.com/keiko-a', instanceId: 'inst-c' }),
      () => { otherInstanceIdHits += 1 },
    )

    try {
      broadcastGatewayTokenWebLoginDisabled({
        gatewayAddress: 'https://example.com/keiko-a',
        instanceId: 'inst-a',
      })
      expect(sameInstanceHits).toBe(1)
      expect(otherPathHits).toBe(0)
      expect(otherInstanceIdHits).toBe(0)
    } finally {
      unsubSame()
      unsubOtherPath()
      unsubOtherId()
    }
  })

  it('syncs auth-updated and auth-cleared strictly by instanceId without leaking tokens or affecting other instances', () => {
    ;(globalThis as { BroadcastChannel?: unknown }).BroadcastChannel = FakeBroadcastChannel

    const receivedPayloads: unknown[] = []
    const originalPostMessage = FakeBroadcastChannel.prototype.postMessage
    FakeBroadcastChannel.prototype.postMessage = function (data: unknown) {
      receivedPayloads.push(data)
      originalPostMessage.call(this, data)
    }

    const updatedUsers: string[] = []
    let instACleared = 0
    let instBCleared = 0
    let instBUpdated = 0

    expect(matchesAuthSyncInstance({ type: 'auth-updated', instanceId: 'inst-a', userId: 'usr_1' }, 'inst-a')).toBe(true)
    expect(matchesAuthSyncInstance({ type: 'auth-updated', instanceId: 'inst-a', userId: 'usr_1' }, 'inst-b')).toBe(false)
    expect(matchesAuthSyncInstance({ type: 'auth-cleared', instanceId: 'inst-a' }, undefined)).toBe(false)

    const unsubA = subscribeAuthSync(
      () => 'inst-a',
      {
        onAuthUpdated: (event) => { updatedUsers.push(event.userId) },
        onAuthCleared: () => { instACleared += 1 },
      },
    )
    const unsubB = subscribeAuthSync(
      () => 'inst-b',
      {
        onAuthUpdated: () => { instBUpdated += 1 },
        onAuthCleared: () => { instBCleared += 1 },
      },
    )

    try {
      broadcastAuthUpdated({ instanceId: 'inst-a', userId: 'usr_alice0000001' })
      broadcastAuthCleared({ instanceId: 'inst-a' })

      expect(updatedUsers).toEqual(['usr_alice0000001'])
      expect(instACleared).toBe(1)
      expect(instBUpdated).toBe(0)
      expect(instBCleared).toBe(0)
      // 确保广播载荷绝不含 token 字段
      for (const payload of receivedPayloads) {
        expect(Object.prototype.hasOwnProperty.call(payload, 'token')).toBe(false)
      }
    } finally {
      FakeBroadcastChannel.prototype.postMessage = originalPostMessage
      unsubA()
      unsubB()
    }
  })
})
