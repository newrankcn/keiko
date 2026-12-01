import type { FastifyReply, FastifyRequest } from 'fastify'
import { describe, expect, it } from 'vitest'
import {
  parseIfMatch,
  parsePositiveVersion,
  resolveDocumentPrecondition,
  resourceVersionConflict,
  setEntityTag,
} from '../src/transport/http/concurrency.js'

function mockRequest(headers: Record<string, string | string[] | undefined> = {}): FastifyRequest {
  return { headers } as unknown as FastifyRequest
}

function captureErrorCode(action: () => unknown): string | undefined {
  try {
    action()
    return undefined
  } catch (error) {
    return (error as { code?: string }).code
  }
}

describe('HTTP concurrency precondition helpers', () => {
  it('requires If-Match by default and parses strong ETag values', () => {
    expect(captureErrorCode(() => parseIfMatch(mockRequest()))).toBe('PRECONDITION_REQUIRED')
    expect(parseIfMatch(mockRequest(), false)).toBeUndefined()
    expect(parseIfMatch(mockRequest({ 'if-match': '"rev-1"' }))).toBe('rev-1')
    expect(parseIfMatch(mockRequest({ 'if-match': '42' }))).toBe('42')
  })

  it('rejects wildcard, weak, multi-value, or malformed If-Match headers', () => {
    for (const value of ['*', 'W/"rev-1"', 'w/"rev-1"', '"a", "b"', '""', '   ', 'bad\nrev']) {
      expect(captureErrorCode(() => parseIfMatch(mockRequest({ 'if-match': value })))).toBe('INVALID_ARGUMENTS')
    }
    expect(captureErrorCode(() => parseIfMatch(mockRequest({ 'if-match': ['"a"', '"b"'] })))).toBe('INVALID_ARGUMENTS')
  })

  it('resolves document preconditions strictly from If-Match or If-None-Match: *', () => {
    expect(resolveDocumentPrecondition(mockRequest({ 'if-none-match': '*' }))).toBeNull()
    expect(resolveDocumentPrecondition(mockRequest({ 'if-match': '"abc123"' }))).toBe('abc123')
    expect(captureErrorCode(() => resolveDocumentPrecondition(mockRequest()))).toBe('PRECONDITION_REQUIRED')
    expect(captureErrorCode(() => resolveDocumentPrecondition(mockRequest({ 'if-none-match': '"abc123"' })))).toBe('INVALID_ARGUMENTS')
    expect(captureErrorCode(() => resolveDocumentPrecondition(mockRequest({ 'if-match': '"a"', 'if-none-match': '*' })))).toBe('INVALID_ARGUMENTS')
  })

  it('parses positive integer versions and sets quoted ETag headers', () => {
    expect(parsePositiveVersion('1')).toBe(1)
    expect(parsePositiveVersion('42')).toBe(42)
    expect(parsePositiveVersion('0')).toBeNull()
    expect(parsePositiveVersion('-1')).toBeNull()
    expect(parsePositiveVersion('01')).toBeNull()
    expect(parsePositiveVersion('abc')).toBeNull()

    const headers = new Map<string, string>()
    const reply = {
      header(name: string, value: string) {
        headers.set(name, value)
        return this
      },
    } as unknown as FastifyReply

    setEntityTag(reply, undefined)
    setEntityTag(reply, null)
    setEntityTag(reply, '')
    expect(headers.size).toBe(0)

    setEntityTag(reply, 7)
    expect(headers.get('ETag')).toBe('"7"')

    const conflict = resourceVersionConflict('版本冲突', 9)
    expect(conflict.code).toBe('RESOURCE_VERSION_CONFLICT')
    expect(conflict.currentRevision).toBe('9')
  })
})
