import { describe, expect, it } from 'vitest'
import type { SessionInputRecord } from '@keiko/protocol'
import {
  appendSessionInputText,
  isMergeableSessionInput,
  isSessionInputControl,
  isSessionInputDebounceElapsed,
  isWithinSessionInputDebounceWindow,
  SESSION_INPUT_DEBOUNCE_MAX_WAIT_MS,
  SESSION_INPUT_DEBOUNCE_QUIET_MS,
  SESSION_INPUT_MERGED_MAX_BYTES,
} from '../src/infrastructure/session-input-debounce.js'

function makeInput(overrides: Partial<SessionInputRecord> = {}): SessionInputRecord {
  return {
    version: 1,
    revision: 1,
    state: 'queued',
    delivery: 'queue',
    keyHash: 'key',
    requestHash: 'hash',
    input: 'hello',
    attachmentIds: [],
    references: [],
    runId: null,
    targetEventRef: null,
    commitEventRef: null,
    errorCode: null,
    finishedAt: null,
    updatedAt: '2026-12-17T00:00:00.000Z',
    ...overrides,
  }
}

describe('Session input debounce', () => {
  it('waits for the quiet period but never extends beyond the first-message limit', () => {
    const first = '2026-12-17T00:00:00.000Z'
    const last = '2026-12-17T00:00:01.900Z'
    expect(isSessionInputDebounceElapsed(first, first, new Date(Date.parse(first) + SESSION_INPUT_DEBOUNCE_QUIET_MS - 1).toISOString())).toBe(false)
    expect(isSessionInputDebounceElapsed(first, first, new Date(Date.parse(first) + SESSION_INPUT_DEBOUNCE_QUIET_MS).toISOString())).toBe(true)
    expect(isSessionInputDebounceElapsed(first, last,
      new Date(Date.parse(first) + SESSION_INPUT_DEBOUNCE_MAX_WAIT_MS - 1).toISOString())).toBe(false)
    expect(isSessionInputDebounceElapsed(first, last,
      new Date(Date.parse(first) + SESSION_INPUT_DEBOUNCE_MAX_WAIT_MS).toISOString())).toBe(true)
  })

  it('cuts merge groups exactly at the quiet and maximum-wait boundaries', () => {
    const first = '2026-12-17T00:00:00.000Z'
    const at = (milliseconds: number) => new Date(Date.parse(first) + milliseconds).toISOString()
    expect(isWithinSessionInputDebounceWindow(first, first, at(SESSION_INPUT_DEBOUNCE_QUIET_MS - 1))).toBe(true)
    expect(isWithinSessionInputDebounceWindow(first, first, at(SESSION_INPUT_DEBOUNCE_QUIET_MS))).toBe(false)
    expect(isWithinSessionInputDebounceWindow(first, at(2_400), at(SESSION_INPUT_DEBOUNCE_MAX_WAIT_MS - 1))).toBe(true)
    expect(isWithinSessionInputDebounceWindow(first, at(2_400), at(SESSION_INPUT_DEBOUNCE_MAX_WAIT_MS))).toBe(false)
  })

  it('does not let payload size bypass debounce and caps only the merged payload', () => {
    const long = 'x'.repeat(SESSION_INPUT_MERGED_MAX_BYTES)
    expect(isMergeableSessionInput(makeInput({ input: long }))).toBe(true)
    expect(appendSessionInputText('x', 'y')).toBe('x\ny')
    expect(appendSessionInputText(long, 'y')).toBeNull()
  })

  it('does not merge control commands, attachments, or references', () => {
    expect(isSessionInputControl('/compact')).toBe(true)
    expect(isSessionInputControl('/plan')).toBe(true)
    expect(isSessionInputControl('please continue')).toBe(false)
    expect(isMergeableSessionInput(makeInput({ input: '/compact' }))).toBe(false)
    expect(isMergeableSessionInput(makeInput({ attachmentIds: ['image-1'] }))).toBe(false)
    expect(isMergeableSessionInput(makeInput({ references: [{ id: 'one', content: '旧引用' }] }))).toBe(false)
    expect(isMergeableSessionInput(makeInput({ references: [{ id: 'two', content: '句中引用', comment: '意见', offset: 2 }] }))).toBe(false)
  })
})
