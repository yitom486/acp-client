import { parseAcpConfigOptions } from '../../../domain/session/config-options'

export function extractModelOptions(rawConfigOptions: unknown) {
  const parsed = parseAcpConfigOptions(rawConfigOptions)
  let currentModelId: string | null = null
  let currentReasoningEffort: string | null = null
  const models: Array<{ value: string; name: string; description?: string }> = []
  const extraOptions: Array<any> = []

  for (const opt of parsed) {
    if (opt.configId === 'model') {
      currentModelId = typeof opt.currentValue === 'string' ? opt.currentValue : null
      if (opt.options) {
        for (const item of opt.options) {
          models.push({
            value: item.value,
            name: item.name,
            description: item.description,
          })
        }
      }
    } else if (opt.configId === 'reasoning_effort') {
      currentReasoningEffort = typeof opt.currentValue === 'string' ? opt.currentValue : null
      extraOptions.push({
        id: opt.configId,
        name: opt.name,
        kind: {
          Select: {
            current: currentReasoningEffort,
            options: (opt.options ?? []).map((o) => ({
              value: o.value,
              name: o.name,
              description: o.description,
            })),
          },
        },
      })
    } else {
      if (opt.type === 'boolean') {
        extraOptions.push({
          id: opt.configId,
          name: opt.name,
          kind: {
            Boolean: {
              current: Boolean(opt.currentValue),
            },
          },
        })
      } else if (opt.options && opt.options.length > 0) {
        extraOptions.push({
          id: opt.configId,
          name: opt.name,
          kind: {
            Select: {
              current: typeof opt.currentValue === 'string' ? opt.currentValue : null,
              options: opt.options.map((o) => ({
                value: o.value,
                name: o.name,
                description: o.description,
              })),
            },
          },
        })
      }
    }
  }

  return {
    current_model_id: currentModelId,
    current_reasoning_effort: currentReasoningEffort,
    models,
    extra_options: extraOptions,
  }
}
