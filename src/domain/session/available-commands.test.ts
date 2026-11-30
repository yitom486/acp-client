import { describe, expect, it } from 'vitest'
import { AvailableCommandsCache, extractAvailableCommands, formatCommandPrompt } from './available-commands'

const upd = (sessionId: string, availableCommands: unknown) => ({
  sessionId,
  update: { sessionUpdate: 'available_commands_update', availableCommands },
})

describe('available_commands_update', () => {
  it('keeps name, description and input.hint', () => {
    const hit = extractAvailableCommands(
      upd('s1', [
        { name: 'review', description: 'Review', input: { hint: 'branch' }, _meta: { x: 1 } },
        { name: 'init' },
        { description: 'no name' },
        null,
      ]),
    )
    expect(hit).toEqual({
      sessionId: 's1',
      commands: [
        { name: 'review', description: 'Review', input: { hint: 'branch' }, _meta: { x: 1 } },
        { name: 'init', description: '' },
      ],
    })
    expect(extractAvailableCommands({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk' } })).toBeNull()
    expect(extractAvailableCommands(upd('s1', undefined))?.commands).toEqual([])
  })

  it('caches per session and replaces on update', () => {
    const c = new AvailableCommandsCache()
    expect(c.observe({ sessionId: 's1', update: { sessionUpdate: 'plan' } })).toBe(false)
    c.observe(upd('s1', [{ name: 'a', description: '' }]))
    c.observe(upd('s2', [{ name: 'b', description: '' }]))
    c.observe(upd('s1', [{ name: 'c', description: '' }]))
    expect(c.get('s1')?.map((x) => x.name)).toEqual(['c'])
    expect(c.get('s2')?.map((x) => x.name)).toEqual(['b'])
    c.delete('s2')
    expect(c.get('s2')).toBeUndefined()
  })

  it('wait() resolves with commands arriving after the session opened, or undefined on timeout', async () => {
    const c = new AvailableCommandsCache()
    const p = c.wait('s1', 500)
    setTimeout(() => c.observe(upd('s1', [{ name: 'late', description: '' }])), 20)
    expect((await p)?.[0].name).toBe('late')
    expect(await c.wait('s1', 0)).toEqual([{ name: 'late', description: '' }])
    expect(await c.wait('nope', 30)).toBeUndefined()
  })

  it('formats commands as plain prompt text', () => {
    expect(formatCommandPrompt('review', ' main ')).toBe('/review main')
    expect(formatCommandPrompt('/init')).toBe('/init')
  })

  it('releases pending waiters when a session or connection is cleared', async () => {
    const cache = new AvailableCommandsCache()
    const closedSession = cache.wait('closed', 5000)
    const disconnectedSession = cache.wait('disconnected', 5000)
    cache.delete('closed')
    expect(await closedSession).toBeUndefined()
    cache.clear()
    expect(await disconnectedSession).toBeUndefined()
  })
})
