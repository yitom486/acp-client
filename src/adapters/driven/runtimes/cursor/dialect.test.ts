import { describe, expect, it } from 'vitest'
import {
  cursorDialect,
  transformCursorPermissionRequest,
  transformCursorSessionUpdate,
} from './dialect'

describe('cursorDialect', () => {
  it('classifies __ask_question_skip__ permission prompts as nonAutoApprovable questions', () => {
    const result = transformCursorPermissionRequest({
      sessionId: 'sess-1',
      params: {
        toolCall: { toolCallId: 'tc-1', title: 'Which approach?' },
        options: [
          { optionId: 'opt-a', name: 'Approach A', kind: 'allow_once' },
          { optionId: '__ask_question_skip__', name: 'Skip', kind: 'reject_once' },
        ],
      },
    })
    expect(result).toEqual({
      kind: 'question',
      nonAutoApprovable: true,
    })
  })

  it('leaves normal Cursor permission prompts untouched', () => {
    const result = transformCursorPermissionRequest({
      sessionId: 'sess-1',
      params: {
        toolCall: { toolCallId: 'tc-2', title: 'Run shell' },
        options: [
          { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
        ],
      },
    })
    expect(result).toBeUndefined()
  })

  it('converts billing gate text chunks into structured quota provider_notice events', () => {
    const raw = {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '  Upgrade your plan to continue  ' },
      },
    }
    const result = transformCursorSessionUpdate({
      sessionId: 'sess-1',
      raw,
      isReplay: false,
    })
    expect(result).toEqual({
      events: [
        {
          sessionId: 'sess-1',
          raw,
          type: 'provider_notice',
          kind: 'quota',
          message: 'Upgrade your plan to continue',
        },
      ],
    })
  })

  it('preserves replay flag and ignores regular text chunks', () => {
    const rawNotice = {
      sessionId: 'sess-1',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Add a payment method to continue' },
      },
    }
    const replay = cursorDialect.transformSessionUpdate?.({
      sessionId: 'sess-1',
      raw: rawNotice,
      isReplay: true,
    })
    expect(replay?.events?.[0]).toMatchObject({
      type: 'provider_notice',
      kind: 'quota',
      isReplay: true,
    })

    const normal = transformCursorSessionUpdate({
      sessionId: 'sess-1',
      raw: {
        sessionId: 'sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Here is the refactored code.' },
        },
      },
      isReplay: false,
    })
    expect(normal).toBeUndefined()
  })
})
