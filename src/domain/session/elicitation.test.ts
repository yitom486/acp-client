import { describe, expect, it } from 'vitest'
import { isAcpElicitationResponse } from './elicitation'

describe('isAcpElicitationResponse', () => {
  it('accepts decline, cancel, and accept with valid scalar/string[] content', () => {
    expect(isAcpElicitationResponse({ action: 'decline' })).toBe(true)
    expect(isAcpElicitationResponse({ action: 'cancel' })).toBe(true)
    expect(isAcpElicitationResponse({ action: 'accept' })).toBe(true)
    expect(isAcpElicitationResponse({ action: 'accept', content: null })).toBe(true)
    expect(
      isAcpElicitationResponse({
        action: 'accept',
        content: {
          name: 'ExampleHost',
          retries: 3,
          confirmed: true,
          tags: ['a', 'b'],
        },
      }),
    ).toBe(true)
  })

  it('rejects malformed actions and invalid content value types', () => {
    expect(isAcpElicitationResponse(null)).toBe(false)
    expect(isAcpElicitationResponse({ action: 'unknown' })).toBe(false)
    expect(isAcpElicitationResponse({ action: 'accept', content: ['not-object'] })).toBe(false)
    expect(isAcpElicitationResponse({ action: 'accept', content: { nested: { a: 1 } } })).toBe(false)
    expect(isAcpElicitationResponse({ action: 'accept', content: { badNum: Number.NaN } })).toBe(false)
    expect(isAcpElicitationResponse({ action: 'accept', content: { badArr: [1, 2] } })).toBe(false)
  })
})
