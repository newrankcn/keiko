import { describe, expect, it } from 'vitest'
import { MockEchoTool } from '../src/index.js'

describe('@keiko/testkit MockEchoTool', () => {
  it('echoes input parameters with deterministic read metadata', async () => {
    const tool = new MockEchoTool()
    const result = await tool.execute(
      { message: 'hello' },
      {
        runId: 'run-1',
        sessionId: 'session-1',
        toolCallId: 'call-1',
        signal: new AbortController().signal,
      },
    )

    expect(tool.definition.effect).toBe('read')
    expect(result.toolCallId).toBe('call-1')
    expect(result.status).toBe('succeeded')
    expect(JSON.parse(result.output)).toEqual({ echo: { message: 'hello' } })
  })
})
