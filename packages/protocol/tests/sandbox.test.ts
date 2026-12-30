import { describe, expect, it } from 'vitest'
import {
  DEFAULT_HOST_TOOL_CAPABILITIES,
  DEFAULT_SANDBOX_TOOL_CAPABILITIES,
  FILE_ATTACHMENT_LIMITS,
  GATEWAY_ERROR_CODES,
  GATEWAY_HTTP_ERRORS,
  SANDBOX_TOOL_NAMES,
  isAgentExecutionMode,
  isFileAttachmentId,
  isImageAttachmentId,
  normalizeSandboxPlatform,
  resolveAgentToolCapabilities,
  resolveSandboxRuntimeLimits,
  validateAgentToolCapabilities,
} from '../src/index.js'

const MIB = 1024 * 1024
const GIB = 1024 * MIB

describe('Sandbox protocol contracts', () => {
  it('validates executionMode and platform normalization', () => {
    expect(isAgentExecutionMode('host')).toBe(true)
    expect(isAgentExecutionMode('sandbox')).toBe(true)
    expect(isAgentExecutionMode('docker')).toBe(false)
    expect(isAgentExecutionMode(undefined)).toBe(false)

    expect(normalizeSandboxPlatform('linux')).toBe('linux')
    expect(normalizeSandboxPlatform('darwin')).toBe('darwin')
    expect(normalizeSandboxPlatform('win32')).toBe('win32')
    expect(normalizeSandboxPlatform('freebsd')).toBe('other')
    expect(SANDBOX_TOOL_NAMES).toEqual(['sandbox_python', 'sandbox_files'])
  })

  it('auto-derives concurrency and tmpfs limits across machine tiers and honors explicit overrides', () => {
    const tiny = resolveSandboxRuntimeLimits({ effectiveCpus: 1, effectiveMemoryBytes: 2 * GIB })
    expect(tiny.maxConcurrentExecutions).toBe(1)
    expect(tiny.maxResidentInterpreters).toBe(2)
    expect(tiny.workTmpfsBytes).toBe(128 * MIB)
    expect(tiny.outputsTmpfsBytes).toBe(128 * MIB)
    expect(tiny.tmpTmpfsBytes).toBe(32 * MIB)

    const medium = resolveSandboxRuntimeLimits({ effectiveCpus: 4, effectiveMemoryBytes: 8 * GIB })
    expect(medium.maxConcurrentExecutions).toBe(4)
    expect(medium.maxResidentInterpreters).toBe(8)
    expect(medium.workTmpfsBytes).toBe(256 * MIB)
    expect(medium.tmpTmpfsBytes).toBe(64 * MIB)

    const large = resolveSandboxRuntimeLimits({ effectiveCpus: 16, effectiveMemoryBytes: 32 * GIB })
    expect(large.maxConcurrentExecutions).toBe(8)
    expect(large.maxResidentInterpreters).toBe(16)
    expect(large.workTmpfsBytes).toBe(512 * MIB)
    expect(large.tmpTmpfsBytes).toBe(128 * MIB)

    const overridden = resolveSandboxRuntimeLimits(
      { effectiveCpus: 4, effectiveMemoryBytes: 8 * GIB },
      { maxConcurrentExecutions: 6, maxResidentInterpreters: 3, scriptTimeoutMs: 45_000 },
    )
    expect(overridden.maxConcurrentExecutions).toBe(6)
    // maxResidentInterpreters 不得低于 maxConcurrentExecutions
    expect(overridden.maxResidentInterpreters).toBe(6)
    expect(overridden.scriptTimeoutMs).toBe(45_000)
  })

  it('resolves and validates per-agent toolCapabilities defaults for host and sandbox', () => {
    expect(resolveAgentToolCapabilities('host')).toEqual(DEFAULT_HOST_TOOL_CAPABILITIES)
    expect(resolveAgentToolCapabilities('sandbox')).toEqual(DEFAULT_SANDBOX_TOOL_CAPABILITIES)
    expect(DEFAULT_SANDBOX_TOOL_CAPABILITIES).toEqual({
      mcp: true,
      memoryRead: true,
      memoryWrite: false,
      todo: true,
      question: false,
    })

    expect(resolveAgentToolCapabilities('sandbox', { memoryWrite: true, mcp: false })).toEqual({
      mcp: false,
      memoryRead: true,
      memoryWrite: true,
      todo: true,
      question: false,
    })

    expect(validateAgentToolCapabilities({ mcp: false, question: true })).toEqual({
      mcp: false,
      question: true,
    })
    expect(() => validateAgentToolCapabilities('bad')).toThrow()
    expect(() => validateAgentToolCapabilities(['mcp'])).toThrow()
    expect(() => validateAgentToolCapabilities({ bash: true })).toThrow()
    expect(() => validateAgentToolCapabilities({ mcp: 'yes' })).toThrow()
  })

  it('distinguishes file attachments (fil_) from image attachments (img_) and registers SANDBOX error codes', () => {
    expect(isFileAttachmentId('fil_123e4567-e89b-12d3-a456-426614174000')).toBe(true)
    expect(isImageAttachmentId('fil_123e4567-e89b-12d3-a456-426614174000')).toBe(false)
    expect(isImageAttachmentId('img_123e4567-e89b-12d3-a456-426614174000')).toBe(true)
    expect(isFileAttachmentId('img_123e4567-e89b-12d3-a456-426614174000')).toBe(false)
    expect(FILE_ATTACHMENT_LIMITS.maxFileBytes).toBe(50 * MIB)

    const sandboxCodes = [
      'SANDBOX_PLATFORM_UNSUPPORTED',
      'SANDBOX_UNAVAILABLE',
      'SANDBOX_EXECUTION_MODE_MISMATCH',
      'SANDBOX_AGENT_BUSY',
      'SANDBOX_CAPACITY_EXCEEDED',
      'SANDBOX_QUOTA_EXCEEDED',
      'SANDBOX_FILE_DELIVERY_FAILED',
    ] as const
    for (const code of sandboxCodes) {
      expect(GATEWAY_ERROR_CODES[code]).toBe(code)
      expect(GATEWAY_HTTP_ERRORS[code]).toBeDefined()
      expect(GATEWAY_HTTP_ERRORS[code].status).toBeGreaterThanOrEqual(400)
    }
  })
})
