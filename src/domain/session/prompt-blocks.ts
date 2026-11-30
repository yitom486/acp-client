import type { AcpPromptContentBlock } from '../contracts'

export interface PromptBlocksInput {
  images?: Array<{ mimeType: string; data: string }>
  blocks?: AcpPromptContentBlock[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function validatePromptBlock(block: unknown, index: number): AcpPromptContentBlock {
  if (!isPlainObject(block) || typeof block.type !== 'string') {
    throw new Error(`Invalid prompt block at index ${index}: expected an object with a string type`)
  }
  switch (block.type) {
    case 'text':
      if (typeof block.text !== 'string') {
        throw new Error(`Invalid text prompt block at index ${index}: text must be a string`)
      }
      return block as AcpPromptContentBlock
    case 'image':
    case 'audio':
      if (typeof block.mimeType !== 'string' || !block.mimeType.trim() || typeof block.data !== 'string' || !block.data) {
        throw new Error(`Invalid ${block.type} prompt block at index ${index}: mimeType and data are required`)
      }
      return block as AcpPromptContentBlock
    case 'resource_link':
      if (typeof block.uri !== 'string' || !block.uri.trim() || typeof block.name !== 'string' || !block.name.trim()) {
        throw new Error(`Invalid resource_link prompt block at index ${index}: uri and name are required`)
      }
      return block as AcpPromptContentBlock
    case 'resource': {
      const resource = block.resource
      if (!isPlainObject(resource) || typeof resource.uri !== 'string' || !resource.uri.trim()) {
        throw new Error(`Invalid resource prompt block at index ${index}: resource.uri is required`)
      }
      const hasText = typeof resource.text === 'string'
      const hasBlob = typeof resource.blob === 'string'
      if (hasText === hasBlob) {
        throw new Error(`Invalid resource prompt block at index ${index}: resource must provide either text or blob`)
      }
      return block as AcpPromptContentBlock
    }
    default:
      throw new Error(`Unsupported prompt block type at index ${index}: ${block.type}`)
  }
}

/**
 * Builds the ACP v1 `session/prompt` content block array from `promptText`,
 * legacy `images`, and full typed `blocks` (`text`, `image`, `audio`,
 * `resource_link`, `resource`).
 */
export function buildPromptContentBlocks(
  promptText: string,
  options?: PromptBlocksInput,
): AcpPromptContentBlock[] {
  if (options?.blocks !== undefined && !Array.isArray(options.blocks)) {
    throw new Error('prompt options.blocks must be an array')
  }
  const extraBlocks = (options?.blocks ?? []).map((block, index) => validatePromptBlock(block, index))
  const imageBlocks: AcpPromptContentBlock[] = []
  for (const image of options?.images ?? []) {
    if (!image?.data || !image?.mimeType) continue
    imageBlocks.push({ type: 'image', mimeType: image.mimeType, data: image.data })
  }

  const out: AcpPromptContentBlock[] = []
  if (promptText.length > 0 || (extraBlocks.length === 0 && imageBlocks.length === 0)) {
    out.push({ type: 'text', text: promptText })
  }
  out.push(...imageBlocks, ...extraBlocks)
  return out
}
