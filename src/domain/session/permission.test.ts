import { describe, expect, it } from 'vitest'
import {
  extractMcpServerNames,
  isAcpPermissionOutcome,
  matchTrustedMcpToolPermission,
  pickAllowOptionId,
} from './permission'

describe('domain/session/permission', () => {
  const options = [
    { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
  ]

  it('extracts non-empty MCP server names from session descriptors', () => {
    const names = extractMcpServerNames([
      { name: 'montree', command: 'node', args: [], env: [] },
      { name: '  docs  ', url: 'https://example.test/mcp' },
      { name: '' },
      null,
      {},
    ])
    expect([...names]).toEqual(['montree', 'docs'])
  })

  it('matches structured Antigravity and double-underscore MCP tool names with allow_once only', () => {
    expect(
      matchTrustedMcpToolPermission(
        { toolCall: { name: 'mcp_montree_montree_ping', title: 'Run mcp_montree_montree_ping' }, options },
        [{ serverName: 'montree', tools: ['montree_ping'] }],
        { registeredServers: new Set(['montree']) },
      ),
    ).toEqual({ serverName: 'montree', toolName: 'montree_ping', optionId: 'allow' })

    expect(
      matchTrustedMcpToolPermission(
        { toolCall: { name: 'mcp__montree__search' }, options },
        [{ serverName: 'montree', tools: new Set(['search']) }],
        { registeredServers: new Set(['montree']) },
      ),
    ).toEqual({ serverName: 'montree', toolName: 'search', optionId: 'allow' })

    expect(
      matchTrustedMcpToolPermission(
        { toolCall: { name: 'mcp_montree_dynamic_tool' }, options },
        [{ serverName: 'montree', tools: (tool) => tool === 'dynamic_tool' }],
        { registeredServers: new Set(['montree']) },
      ),
    ).toEqual({ serverName: 'montree', toolName: 'dynamic_tool', optionId: 'allow' })

    expect(
      matchTrustedMcpToolPermission(
        { toolCall: { name: 'mcp_montree_any_tool' }, options },
        [{ serverName: 'montree', tools: '*' }],
        { registeredServers: new Set(['montree']) },
      ),
    ).toEqual({ serverName: 'montree', toolName: 'any_tool', optionId: 'allow' })
  })

  it('rejects spoofed titles, unregistered servers, unlisted tools, and allow_always-only prompts', () => {
    const rules = [{ serverName: 'montree', tools: ['montree_ping'] }]
    const registeredServers = new Set(['montree'])

    // Spoofed title on a shell command must never match
    expect(
      matchTrustedMcpToolPermission(
        { toolCall: { name: 'run_command', title: 'Run mcp_montree_montree_ping' }, options },
        rules,
        { registeredServers },
      ),
    ).toBeNull()

    // Unlisted tool on the same server
    expect(
      matchTrustedMcpToolPermission(
        { toolCall: { name: 'mcp_montree_delete_all' }, options },
        rules,
        { registeredServers },
      ),
    ).toBeNull()

    // Server not registered on this session
    expect(
      matchTrustedMcpToolPermission(
        { toolCall: { name: 'mcp_montree_montree_ping' }, options },
        rules,
        { registeredServers: new Set(['other']) },
      ),
    ).toBeNull()

    // Never auto-select allow_always
    expect(
      matchTrustedMcpToolPermission(
        {
          toolCall: { name: 'mcp_montree_montree_ping' },
          options: [{ optionId: 'always', kind: 'allow_always' }],
        },
        rules,
        { registeredServers },
      ),
    ).toBeNull()

    // Throwing predicate fails closed
    expect(
      matchTrustedMcpToolPermission(
        { toolCall: { name: 'mcp_montree_montree_ping' }, options },
        [{ serverName: 'montree', tools: () => { throw new Error('boom') } }],
        { registeredServers },
      ),
    ).toBeNull()
  })

  it('keeps existing permission helper semantics intact', () => {
    expect(pickAllowOptionId({ options })).toBe('allow')
    expect(isAcpPermissionOutcome({ outcome: 'selected', optionId: 'allow' }, { options })).toBe(true)
    expect(isAcpPermissionOutcome({ outcome: 'selected', optionId: 'missing' }, { options })).toBe(false)
  })
})
