import { RequestError } from '@agentclientprotocol/sdk'
import type { AcpNormalizedPermissionRequest } from '../../../../domain/session/permission'
import type { AcpSessionEvent } from '../../../../domain/session/session-events'
import type {
  RuntimeDialectCapability,
  RuntimeDialectNotificationContext,
  RuntimeDialectRequestContext,
  RuntimeDialectSessionUpdateResult,
} from '../../../../ports'
import { answersForQuestion, questionPermissionParams, readDialectQuestions } from '../_shared/dialect-questions'

/** Cursor re-emits refused questions as permission prompts whose options include this skip option. */
const CURSOR_QUESTION_FALLBACK_SKIP = '__ask_question_skip__'

/** Cursor's exact chunk for billing / plan-gate refusal. */
const CURSOR_BILLING_NOTICE = /^\s*(?:Upgrade your plan|Add a payment method) to continue\s*$/

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

export function transformCursorPermissionRequest(
  context: RuntimeDialectRequestContext,
): AcpNormalizedPermissionRequest | undefined {
  const options = context.params.options
  if (!Array.isArray(options)) return undefined
  const isFallbackQuestion = options.some((opt) => {
    const rec = asRecord(opt)
    return rec?.optionId === CURSOR_QUESTION_FALLBACK_SKIP || rec?.id === CURSOR_QUESTION_FALLBACK_SKIP
  })
  if (isFallbackQuestion) {
    return {
      kind: 'question',
      nonAutoApprovable: true,
    }
  }
  return undefined
}

export function transformCursorSessionUpdate(
  context: RuntimeDialectNotificationContext,
): RuntimeDialectSessionUpdateResult | undefined {
  const update = asRecord(context.raw.update)
  if (!update || update.sessionUpdate !== 'agent_message_chunk') return undefined
  const content = asRecord(update.content)
  if (!content || content.type !== 'text' || typeof content.text !== 'string') return undefined

  if (CURSOR_BILLING_NOTICE.test(content.text)) {
    const event: AcpSessionEvent = {
      ...(context.isReplay ? { isReplay: true as const } : {}),
      sessionId: context.sessionId,
      raw: context.raw,
      type: 'provider_notice',
      kind: 'quota',
      message: content.text.trim(),
    }
    return { events: [event] }
  }
  return undefined
}

export const cursorDialect: RuntimeDialectCapability = {
  clientMetadata: { parameterizedModelPicker: true },
  extensionRequests: {
    'cursor/ask_question': async ({ params, askQuestion }) => {
      const questions = readDialectQuestions(params.questions, 'cursor')
      const outcome = await askQuestion(questionPermissionParams(params, questions))
      if (outcome.outcome === 'cancelled') return { outcome }
      const answers = questions.map((question, index) => {
        const selectedOptionIds = [...new Set(answersForQuestion(outcome, question, index))]
        if (!selectedOptionIds.length || (!question.multiSelect && selectedOptionIds.length !== 1) ||
            selectedOptionIds.some((id) => !question.options.some((option) => option.id === id))) {
          throw RequestError.invalidParams(undefined, 'Answer each Cursor question with an offered option')
        }
        return { questionId: question.id, selectedOptionIds }
      })
      return { outcome: { outcome: 'answered', answers } }
    },
    'cursor/create_plan': ({ params, emitUpdate }) => {
      if ((params.plan != null && typeof params.plan !== 'string') ||
          (params.overview != null && typeof params.overview !== 'string')) {
        throw RequestError.invalidParams(undefined, 'Invalid Cursor plan')
      }
      const text = typeof params.plan === 'string' && params.plan.trim() ? params.plan : params.overview
      if (!emitUpdate({ sessionUpdate: 'plan_proposed', text })) {
        throw RequestError.invalidParams(undefined, 'Cannot associate the Cursor plan with a session')
      }
      return { outcome: { outcome: 'accepted' } }
    },
    'cursor/update_todos': () => ({}),
    'cursor/task': () => ({}),
    'cursor/generate_image': () => ({}),
  },
  transformPermissionRequest: transformCursorPermissionRequest,
  transformSessionUpdate: transformCursorSessionUpdate,
}
