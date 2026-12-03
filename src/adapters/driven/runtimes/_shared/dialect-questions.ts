import { RequestError } from '@agentclientprotocol/sdk'
import type { AcpPermissionOutcome } from '../../../../domain/contracts'

interface QuestionOption {
  id: string
  label: string
  description?: string
}

interface DialectQuestion {
  id: string
  question: string
  header?: string
  multiSelect: boolean
  options: QuestionOption[]
  allowFreeText?: true
  skippable?: true
}

export function readDialectQuestions(value: unknown, provider: 'cursor' | 'grok' | 'qwen'): DialectQuestion[] {
  if (!Array.isArray(value) || !value.length) throw invalidQuestions()
  const questions = value.map((item: unknown, index): DialectQuestion => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalidQuestions()
    const entry = item as Record<string, unknown>
    const text = provider === 'cursor' ? entry.prompt : entry.question
    const id = provider === 'cursor' ? entry.id : provider === 'qwen' ? String(index) : `q${index + 1}`
    if (typeof id !== 'string' || !id || typeof text !== 'string' || !text || !Array.isArray(entry.options)) {
      throw invalidQuestions()
    }
    const options = entry.options.map((option: unknown, optionIndex: number) => {
      const choice = option as Partial<QuestionOption> | null
      const optionId = provider === 'cursor' ? choice?.id : `o${optionIndex + 1}`
      if (typeof optionId !== 'string' || !optionId || typeof choice?.label !== 'string' || !choice.label) {
        throw invalidQuestions()
      }
      return {
        id: optionId,
        label: choice.label,
        ...(typeof choice.description === 'string' ? { description: choice.description } : {}),
      }
    })
    if ((provider === 'cursor' && !options.length) || new Set(options.map((option) => option.id)).size !== options.length) {
      throw invalidQuestions()
    }
    return {
      id,
      question: text,
      ...(typeof entry.header === 'string' ? { header: entry.header } : {}),
      multiSelect: (provider === 'cursor' ? entry.allowMultiple : entry.multiSelect) === true,
      options,
      ...(provider !== 'cursor' ? { allowFreeText: true } : {}),
      ...(provider === 'grok' ? { skippable: true } : {}),
    }
  })
  if (new Set(questions.map((question) => question.id)).size !== questions.length) throw invalidQuestions()
  return questions
}

function invalidQuestions(): RequestError {
  return RequestError.invalidParams(undefined, 'Invalid provider questions')
}

export function questionPermissionParams(
  params: Record<string, unknown>,
  questions: DialectQuestion[],
): Record<string, unknown> {
  const { question, options } = questions[0]
  return {
    ...params,
    questions,
    toolCall: params.toolCall ?? { id: params.toolCallId, title: params.title ?? question },
    options: params.options ?? options.map(({ id, label }) => ({ optionId: id, name: label, kind: 'allow_once' })),
  }
}

export function answersForQuestion(
  outcome: Extract<AcpPermissionOutcome, { outcome: 'selected' }>,
  question: DialectQuestion,
  index: number,
): string[] {
  if (outcome.answers) {
    for (const key of [question.id, question.question]) {
      if (Object.hasOwn(outcome.answers, key)) return outcome.answers[key]
    }
    return []
  }
  return index === 0 ? [outcome.optionId] : []
}
