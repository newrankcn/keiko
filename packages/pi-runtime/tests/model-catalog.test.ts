import { describe, expect, it } from 'vitest'
import { stripReasoningSummary } from '../src/model-catalog.js'

describe('stripReasoningSummary', () => {
  it('removes reasoning.summary while keeping effort and include', () => {
    const payload = {
      model: 'gpt-5.2',
      stream: true,
      reasoning: { effort: 'high', summary: 'auto' },
      include: ['reasoning.encrypted_content'],
    }

    expect(stripReasoningSummary(payload)).toEqual({
      model: 'gpt-5.2',
      stream: true,
      reasoning: { effort: 'high' },
      include: ['reasoning.encrypted_content'],
    })
  })

  it('does not mutate the original payload', () => {
    const payload = { reasoning: { effort: 'medium', summary: 'detailed' } }

    stripReasoningSummary(payload)

    expect(payload.reasoning).toEqual({ effort: 'medium', summary: 'detailed' })
  })

  it('returns the payload unchanged when reasoning or summary is absent', () => {
    const withoutReasoning = { model: 'gpt-5.2', stream: true }
    const withoutSummary = { reasoning: { effort: 'none' } }

    expect(stripReasoningSummary(withoutReasoning)).toBe(withoutReasoning)
    expect(stripReasoningSummary(withoutSummary)).toBe(withoutSummary)
  })

  it('returns non-object payloads unchanged', () => {
    expect(stripReasoningSummary(undefined)).toBeUndefined()
    expect(stripReasoningSummary(null)).toBeNull()
    expect(stripReasoningSummary('payload')).toBe('payload')
    expect(stripReasoningSummary([{ reasoning: { summary: 'auto' } }])).toEqual([{ reasoning: { summary: 'auto' } }])
  })
})
