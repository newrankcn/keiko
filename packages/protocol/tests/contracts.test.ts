import { describe, expect, it } from 'vitest'
import {
  buildChannelSessionKey,
  buildKeikoSessionKey,
  containsSecretValue,
  parseSessionKey,
  redactSecretText,
  redactSecretTextParts,
  restoreChannelRoute,
} from '../src/index.js'

describe('@keiko/protocol session keys', () => {
  it('builds and parses canonical local session keys', () => {
    const key = buildKeikoSessionKey('Main', 'route-42')
    expect(key).toBe('agent:main:keiko:desktop:local:route-42')

    const parsed = parseSessionKey(key)
    expect(parsed.kind).toBe('local')
    expect(parsed.agentId).toBe('main')
    if (parsed.kind === 'local') {
      expect(parsed.routeId).toBe('route-42')
    }
  })

  it('builds channel session keys and restores routes consistently', () => {
    const key = buildChannelSessionKey({
      agentId: 'main',
      channel: 'wecom',
      accountId: 'bot-1',
      peer: { kind: 'direct', id: 'user-7' },
      dmScope: 'per-account-channel-peer',
    })

    const route = restoreChannelRoute('main', {
      channelType: 'wecom',
      accountId: 'bot-1',
      peer: { kind: 'direct', id: 'user-7' },
      sessionKey: key,
    })

    expect(route.agentId).toBe('main')
    expect(route.baseSessionKey).toBe(key)
    expect(route.dmScope).toBe('per-account-channel-peer')
  })

  it('rejects malformed session keys', () => {
    expect(() => parseSessionKey('')).toThrow()
    expect(() => parseSessionKey('agent:main:too-short')).toThrow()
  })
})

describe('@keiko/protocol secret redaction', () => {
  it('redacts raw and JSON-escaped secret occurrences', () => {
    const secret = 'sk-secret-token-12345'
    expect(containsSecretValue(`Authorization: Bearer ${secret}`, [secret])).toBe(true)
    expect(redactSecretText(`token=${secret}`, [secret])).toBe('token=[REDACTED]')
    expect(redactSecretTextParts(['prefix sk-secret-', 'token-12345 suffix'], [secret])).toEqual([
      'prefix [REDACTED]',
      '[REDACTED] suffix',
    ])
  })

  it('leaves text untouched when secrets list is empty', () => {
    expect(redactSecretText('safe output', [''])).toBe('safe output')
    expect(containsSecretValue('safe output', [])).toBe(false)
  })
})
