import type {
  AcpAdvertisedModelEfforts,
  AcpModelChoice,
  AcpModelVariantFamilies,
} from '../../../../domain/session/config-options'

export const ANTIGRAVITY_EFFORT_LEVELS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const

export type AntigravityEffortLevel = (typeof ANTIGRAVITY_EFFORT_LEVELS)[number]

const ANTIGRAVITY_LEVEL_SUFFIX = new RegExp(
  `^(.+)[-:](${ANTIGRAVITY_EFFORT_LEVELS.join('|')})$`,
)

const EFFORT_LABELS: Readonly<Record<AntigravityEffortLevel, string>> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
}

export interface ParsedAntigravityLevelModelId {
  family: string
  separator: '-' | ':'
  level: AntigravityEffortLevel
}

/** Parse `<family>:<level>` or `<family>-<level>` Antigravity model IDs. */
export function parseAntigravityLevelModelId(
  modelId: string,
): ParsedAntigravityLevelModelId | null {
  const match = ANTIGRAVITY_LEVEL_SUFFIX.exec(modelId)
  if (!match) return null
  const family = match[1]!
  const separator = modelId[family.length] === ':' ? ':' : '-'
  return {
    family,
    separator,
    level: match[2] as AntigravityEffortLevel,
  }
}

function effortLabel(label: string, level: AntigravityEffortLevel): string {
  return /\(([^()]+)\)$/.exec(label)?.[1] ?? EFFORT_LABELS[level]
}

function familyLabel(label: string, separator: '-' | ':', level: AntigravityEffortLevel): string {
  const stripped = label.replace(/\s*\([^()]+\)$/, '')
  if (stripped !== label) return stripped
  const suffix = `${separator}${level}`
  return separator === ':' && stripped.endsWith(suffix)
    ? stripped.slice(0, -suffix.length)
    : stripped
}

function colonFamilyCounts(models: readonly { id: string }[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const model of models) {
    const parsed = parseAntigravityLevelModelId(model.id)
    if (parsed?.separator === ':') {
      counts.set(parsed.family, (counts.get(parsed.family) ?? 0) + 1)
    }
  }
  return counts
}

function colonVariantEfforts(
  family: string,
  models: readonly AcpModelChoice[],
): AcpAdvertisedModelEfforts | undefined {
  const efforts = ANTIGRAVITY_EFFORT_LEVELS.flatMap((value) => {
    const variant = models.find((model) => model.id === `${family}:${value}`)
    return variant ? [{ value, label: effortLabel(variant.label, value) }] : []
  })
  return efforts.length > 1 ? { efforts } : undefined
}

/**
 * `agy acp` groups built-in `-<level>` models itself, but exposes custom `:<level>`
 * gateway variants flatly on the `model` select with no separate `thought_level` option.
 */
export const antigravityModelVariantFamilies: AcpModelVariantFamilies = {
  collapseChoices(models) {
    const counts = colonFamilyCounts(models)
    const collapsed = new Map<string, AcpModelChoice>()
    for (const model of models) {
      const parsed = parseAntigravityLevelModelId(model.id)
      if (parsed?.separator === ':' && (counts.get(parsed.family) ?? 0) > 1) {
        if (!collapsed.has(parsed.family)) {
          collapsed.set(parsed.family, {
            id: parsed.family,
            label: familyLabel(model.label, ':', parsed.level),
            ...(model.description ? { description: model.description } : {}),
          })
        }
      } else {
        collapsed.set(model.id, model)
      }
    }
    return [...collapsed.values()]
  },

  splitCurrent(modelId, rawModels) {
    const parsed = parseAntigravityLevelModelId(modelId)
    if (parsed?.separator !== ':') return null
    return (colonFamilyCounts(rawModels).get(parsed.family) ?? 0) > 1
      ? { model: parsed.family, effort: parsed.level }
      : null
  },

  resolveModelId(family, effort, rawModels, currentRawModel) {
    if ((colonFamilyCounts(rawModels).get(family) ?? 0) <= 1) return null
    if (effort !== undefined) {
      const candidate = `${family}:${effort}`
      return rawModels.some((model) => model.id === candidate) ? candidate : null
    }
    if (currentRawModel) {
      const current = parseAntigravityLevelModelId(currentRawModel)
      if (
        current?.separator === ':' &&
        current.family === family &&
        rawModels.some((model) => model.id === currentRawModel)
      ) {
        return currentRawModel
      }
    }
    if (rawModels.some((model) => model.id === family)) {
      return family
    }
    return (
      rawModels.find((model) => {
        const parsed = parseAntigravityLevelModelId(model.id)
        return parsed?.separator === ':' && parsed.family === family
      })?.id ?? null
    )
  },

  efforts(family, rawModels) {
    return colonVariantEfforts(family, rawModels)
  },
}
