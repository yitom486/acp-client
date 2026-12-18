import { describe, expect, it } from 'vitest'
import { eligibleForApproval, SessionApprovals } from './session-approvals'

const call = { name: 'read', rawInput: { path: 'a' }, toolCallId: '1' }
const once = { kind: 'allow_once', optionId: 'yes' }
const params = { toolCall: call, options: [once] }

describe('SessionApprovals', () => {
  it('requires an unambiguous one-time grant and a structured tool call', () => {
    const auto = new SessionApprovals('auto')
    for (const options of [[], [{ ...once, kind: 'allow_always' }], [once, { ...once, optionId: 'x' }],
      [once, { ...once, kind: 'reject_once' }], [null], [{ ...once, optionId: ' ' }]]) {
      expect(auto.evaluate({ ...params, options })).toBeUndefined()
    }
    expect(auto.evaluate({ options: [once] })).toBeUndefined()
    expect(new SessionApprovals().evaluate(params)).toBeUndefined()
    expect(auto.evaluate(params)?.granted).toBe(true)
  })

  it('keeps questions, elicitation and risk warnings with the user', () => {
    for (const kind of ['question', 'elicitation'] as const) {
      expect(eligibleForApproval(params, { kind })).toBe(false)
      expect(eligibleForApproval({ ...params, kind })).toBe(false)
    }
    expect(eligibleForApproval(params, { kind: 'permission', securityWarning: {} })).toBe(false)
    expect(eligibleForApproval(params, { kind: 'permission', nonAutoApprovable: true })).toBe(false)
  })

  it('only reuses a confirmed request with identical inputs in its own session', () => {
    const policy = new SessionApprovals('session')
    const first = policy.evaluate(params)
    expect(first?.granted).toBe(false)
    first?.remember?.()
    expect(policy.evaluate({ ...params, toolCall: { ...call, toolCallId: '2' } })?.granted).toBe(true)
    expect(policy.evaluate({ ...params, toolCall: { ...call, rawInput: { path: 'b' } } })?.granted).toBe(false)
    expect(policy.evaluate({ ...params, toolCall: { title: 'read' } })).toBeUndefined()
    expect(new SessionApprovals('session').evaluate(params)?.granted).toBe(false)
  })
})
