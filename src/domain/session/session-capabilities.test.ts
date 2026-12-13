import { describe, expect, it } from 'vitest'
import {
  narrowAgentCapabilities,
  parseLoadSessionSupported,
  parsePromptCapabilities,
  parseResumeSessionSupported,
  resolveDeclaredCapabilities,
} from './session-capabilities'

describe('session capabilities', () => {
  it('distinguishes missing audio metadata from explicit rejection and plugin limits', () => {
    const supported = { promptCapabilities: { audio: true } }
    expect(narrowAgentCapabilities(undefined, supported).audioPromptSupport).toBe('supported')
    expect(narrowAgentCapabilities({ audioPrompts: false }, supported).audioPromptSupport).toBe('unsupported')
    expect(narrowAgentCapabilities(undefined, { promptCapabilities: { image: true } }).audioPromptSupport).toBe('unknown')
    expect(narrowAgentCapabilities(undefined, { promptCapabilities: { audio: false } }).audioPromptSupport).toBe('unsupported')
  })

  it('parses loadSession', () => {
    expect(parseLoadSessionSupported({ loadSession: true })).toBe(true)
    expect(parseLoadSessionSupported({})).toBe(false)
  })

  it('parses resume as true or empty object (codex-acp)', () => {
    expect(
      parseResumeSessionSupported({
        sessionCapabilities: { resume: {} },
      }),
    ).toBe(true)
    expect(
      parseResumeSessionSupported({
        sessionCapabilities: { resume: true },
      }),
    ).toBe(true)
    expect(parseResumeSessionSupported({ sessionCapabilities: {} })).toBe(false)
    expect(parseResumeSessionSupported({})).toBe(false)
  })

  it('parses promptCapabilities.image', () => {
    expect(parsePromptCapabilities({ promptCapabilities: { image: true } }).image).toBe(true)
    expect(parsePromptCapabilities({ promptCapabilities: {} }).image).toBe(false)
    expect(parsePromptCapabilities({}).image).toBeUndefined()
  })

  it('narrows declared capability upper bounds against initialize response and never widens them', () => {
    const declared = {
      imagePrompts: false,
      steering: 'inject' as const,
      compaction: true,
      loadSession: true,
      resumeSession: true,
    }

    // Before handshake: keeps declared upper bounds.
    const atRest = resolveDeclaredCapabilities(declared)
    expect(atRest.imagePrompts).toBe(false)
    expect(atRest.steering).toBe('inject')
    expect(atRest.compaction).toBe(true)
    expect(atRest.loadSession).toBe(true)

    // After handshake: server advertises image=true, loadSession=false, resume={}.
    const live = narrowAgentCapabilities(declared, {
      loadSession: false,
      sessionCapabilities: { resume: {}, list: {} },
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
      mcpCapabilities: { http: true },
    })

    // Explicitly disabled plugin capability must never be widened by server handshake.
    expect(live.imagePrompts).toBe(false)
    // Missing/false server capability narrows plugin upper bound down to false.
    expect(live.loadSession).toBe(false)
    expect(live.closeSession).toBe(false)
    expect(live.audioPrompts).toBe(false)
    // Supported server capabilities remain enabled within plugin bounds.
    expect(live.resumeSession).toBe(true)
    expect(live.listSessions).toBe(true)
    expect(live.mcpHttp).toBe(true)
    expect(live.embeddedContext).toBe(true)
    // Static runtime declarations remain intact.
    expect(live.steering).toBe('inject')
    expect(live.compaction).toBe(true)
  })
})
