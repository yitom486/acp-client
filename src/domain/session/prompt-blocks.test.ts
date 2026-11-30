import { describe, expect, it } from 'vitest'
import { buildPromptContentBlocks } from './prompt-blocks'

describe('buildPromptContentBlocks', () => {
  it('preserves text and legacy images behavior', () => {
    expect(buildPromptContentBlocks('hello')).toEqual([{ type: 'text', text: 'hello' }])
    expect(
      buildPromptContentBlocks('look', {
        images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
      }),
    ).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
    ])
  })

  it('supports all ACP v1 ContentBlock variants and omits empty leading text when blocks exist', () => {
    const blocks = buildPromptContentBlocks('', {
      blocks: [
        { type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' },
        { type: 'resource_link', uri: 'file:///README.md', name: 'README.md', mimeType: 'text/markdown' },
        { type: 'resource', resource: { uri: 'file:///a.ts', text: 'export const x = 1', mimeType: 'text/typescript' } },
        { type: 'resource', resource: { uri: 'file:///b.bin', blob: 'AQID', mimeType: 'application/octet-stream' } },
      ],
    })
    expect(blocks).toHaveLength(4)
    expect(blocks.map((b) => b.type)).toEqual(['audio', 'resource_link', 'resource', 'resource'])
  })

  it('rejects invalid content blocks', () => {
    expect(() =>
      buildPromptContentBlocks('hi', {
        blocks: [{ type: 'audio', mimeType: '', data: 'abc' }],
      }),
    ).toThrow(/audio/)
    expect(() =>
      buildPromptContentBlocks('hi', {
        blocks: [{ type: 'resource_link', uri: 'file:///x', name: '' }],
      }),
    ).toThrow(/resource_link/)
    expect(() =>
      buildPromptContentBlocks('hi', {
        blocks: [{ type: 'resource', resource: { uri: 'file:///x', text: 'a', blob: 'b' } as any }],
      }),
    ).toThrow(/resource/)
    expect(() =>
      buildPromptContentBlocks('hi', {
        blocks: [{ type: 'video' } as any],
      }),
    ).toThrow(/Unsupported prompt block type/)
  })
})
