import { statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FakeAgent, process, tempDir, typed } from './support.ts'
import type { LogEvent } from '../src/types.ts'

const texts = (messages: readonly { content: readonly { text?: string }[] }[]): string[] => messages.map(message => message.content[0]?.text ?? '')

/** DSH starts again: the session is restored from its log and the agent is created. */
async function restart(dir: string, old: FakeAgent, options: Parameters<typeof process>[1] = {}) {
  const next = process(dir, options)
  const agent = next.attach(new FakeAgent(old.id, old.log))
  agent.record('session/end-seed', {})
  const back = await next.keeper.returned(agent)
  return { ...next, agent, back }
}

/** A conversation with a turn running and two typed messages waiting behind it. */
function busy(dir: string) {
  const first = process(dir)
  const agent = first.attach(new FakeAgent('session-a', []))
  agent.type(typed('start the work'))
  agent.claim()
  agent.type(typed('then add tests'))
  agent.type(typed('and update the README'))
  return { ...first, agent }
}

describe('a stop of DSH', () => {
  it('keeps the queue and puts it back when the conversation returns', async () => {
    const dir = tempDir()
    const { agent, store } = busy(dir)
    agent.dispose()
    expect(agent.queues['next-turn']).toEqual([])
    expect(texts(store.read('session-a').kept.map(entry => entry.message))).toEqual(['then add tests', 'and update the README'])
    expect(statSync(join(dir, 'session-a.json')).mode & 0o777).toBe(0o600)

    const after = await restart(dir, agent)
    expect(texts(after.back)).toEqual(['then add tests', 'and update the README'])
    expect(texts(after.agent.inbox.nextTurn)).toEqual(['then add tests', 'and update the README'])
    // Parked, as after Stop: they run when the conversation next runs.
    expect(after.agent.wakes).toBe(0)
    expect(after.store.read('session-a').kept).toEqual([])
    expect(after.store.read('session-a').pending.map(entry => entry.message.id)).toEqual(after.back.map(message => message.id))
  })

  it('puts them back only once, whatever happens next', async () => {
    const dir = tempDir()
    const { agent } = busy(dir)
    agent.dispose()
    const after = await restart(dir, agent)
    expect(after.back).toHaveLength(2)
    after.agent.claim()
    // A second restart with one message still queued: DSH's own log brings it back, nothing is added.
    const again = await restart(dir, after.agent)
    expect(again.back).toEqual([])
    expect(texts(again.agent.inbox.nextTurn)).toEqual(['and update the README'])
  })

  it('keeps steering that had not reached the model yet, ahead of the queued turns', async () => {
    const dir = tempDir()
    const { agent } = busy(dir)
    agent.steer(agent.queues['next-turn'][1]!.id)
    agent.dispose()
    const after = await restart(dir, agent)
    expect(texts(after.back)).toEqual(['and update the README', 'then add tests'])
  })

  it('keeps only what a person typed', async () => {
    const dir = tempDir()
    const { agent, store } = busy(dir)
    agent.type(typed('a subagent report', 'subagent'))
    agent.dispose()
    expect(store.read('session-a').kept).toHaveLength(2)
  })

  it('starts them at once with restore: run', async () => {
    const dir = tempDir()
    const { agent } = busy(dir)
    agent.dispose()
    const after = await restart(dir, agent, { restore: 'run' })
    expect(after.agent.wakes).toBe(2)
  })

  it('leaves them for /queue restore with restore: off', async () => {
    const dir = tempDir()
    const { agent } = busy(dir)
    agent.dispose()
    const after = await restart(dir, agent, { restore: 'off' })
    expect(after.back).toEqual([])
    expect(after.agent.inbox.nextTurn).toEqual([])
    const listing = await after.keeper.listing(after.agent)
    expect(texts(listing.kept.map(entry => entry.message))).toEqual(['then add tests', 'and update the README'])
    // Found in the log too, but kept messages are listed once.
    expect(listing.dropped).toEqual([])
    const { back, started } = after.keeper.restore(after.agent, listing, [2])
    expect(texts(back)).toEqual(['and update the README'])
    expect(started).toBe(true)
    expect(after.agent.wakes).toBe(1)
    expect(after.store.read('session-a').kept).toHaveLength(1)
  })

  it('forgets kept messages after keepDays', async () => {
    const dir = tempDir()
    const { agent } = busy(dir)
    agent.dispose()
    const after = await restart(dir, agent, { now: () => Date.now() + 31 * 24 * 60 * 60 * 1000 })
    expect(after.back).toEqual([])
    expect(after.store.read('session-a').kept).toEqual([])
  })
})

describe('what the user did is left alone', () => {
  it('a removed queued message is not kept', async () => {
    const dir = tempDir()
    const { agent, store } = busy(dir)
    agent.inbox.remove(agent.queues['next-turn'][0]!.id)
    agent.dispose()
    expect(texts(store.read('session-a').kept.map(entry => entry.message))).toEqual(['and update the README'])
    const after = await restart(dir, agent)
    expect(texts(after.back)).toEqual(['and update the README'])
  })

  it('an edited message is kept as edited', async () => {
    const dir = tempDir()
    const { agent } = busy(dir)
    const old = agent.queues['next-turn'][0]!
    agent.inbox.replace(old.id, { ...old, content: [{ type: 'text', text: 'then add more tests' }] })
    agent.dispose()
    const after = await restart(dir, agent)
    expect(texts(after.back)).toEqual(['then add more tests', 'and update the README'])
  })

  it('a sent message is not kept, and the Stop button keeps the queue in DSH itself', async () => {
    const dir = tempDir()
    const { agent, store } = busy(dir)
    agent.cancel({ kind: 'user' }, { keepInbox: true })
    agent.claim()
    expect(store.read('session-a').pending.map(entry => entry.message.id)).toEqual([agent.queues['next-turn'][0]!.id])
    agent.dispose()
    const after = await restart(dir, agent)
    expect(texts(after.back)).toEqual(['and update the README'])
  })

  it('a queue cleared for another reason, such as archiving, is not kept', () => {
    const dir = tempDir()
    const { agent, store } = busy(dir)
    agent.cancel({ kind: 'user' })
    expect(store.read('session-a').kept).toEqual([])
    expect(store.read('session-a').pending).toEqual([])
  })

  it('a kept message that was sent or queued again in the meantime is not added again', async () => {
    const dir = tempDir()
    const { agent } = busy(dir)
    const [first, second] = agent.queues['next-turn']
    agent.dispose()
    // Another copy of DSH without this plugin resumed the conversation, and the user typed the same message again.
    const other = new FakeAgent(agent.id, agent.log)
    other.record('session/end-seed', {})
    other.type(first!)
    other.claim()
    other.type(second!)
    const after = await restart(dir, other)
    expect(after.back).toEqual([])
    expect(texts(after.agent.inbox.nextTurn)).toEqual(['and update the README'])
  })
})

describe('a stop the keeper did not see', () => {
  it('is recognised from the log when the conversation was being watched before', async () => {
    const dir = tempDir()
    const { agent, keeper } = busy(dir)
    // The plugin stopped before the agents: the queue is cleared without it.
    Object.defineProperty(agent, 'cancel', { value: FakeAgent.prototype.cancel, configurable: true, writable: true })
    agent.hooks = {}
    agent.dispose()
    expect(keeper.store.read('session-a').kept).toEqual([])
    const after = await restart(dir, agent)
    expect(texts(after.back)).toEqual(['then add tests', 'and update the README'])
  })

  it('is not confused with the user removing messages while the plugin was away', async () => {
    const dir = tempDir()
    const { agent } = busy(dir)
    agent.hooks = {}
    agent.inbox.remove(agent.queues['next-turn'][1]!.id)
    agent.claim()
    agent.record('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const after = await restart(dir, agent)
    expect(after.back).toEqual([])
    expect(after.store.read('session-a').pending).toEqual([])
  })
})

describe('session auto-resume', () => {
  it('its continuation runs first, the messages put back after it', async () => {
    const dir = tempDir()
    const { agent } = busy(dir)
    agent.dispose()
    const after = await restart(dir, agent)
    after.agent.followup(typed('Continue where you stopped.', 'session-auto-resume'))
    expect(texts(after.agent.inbox.nextTurn)).toEqual(['Continue where you stopped.', 'then add tests', 'and update the README'])
  })

  it('other messages keep their place', async () => {
    const dir = tempDir()
    const { agent } = busy(dir)
    agent.dispose()
    const after = await restart(dir, agent)
    after.agent.followup(typed('a new message'))
    expect(texts(after.agent.inbox.nextTurn)).toEqual(['then add tests', 'and update the README', 'a new message'])
  })
})

describe('the wrapper', () => {
  it('is installed once, however often the plugin reloads', () => {
    const dir = tempDir()
    const { agent, keeper } = busy(dir)
    keeper.watch(agent, () => keeper)
    keeper.watch(agent, () => keeper)
    const events: LogEvent[] = agent.log
    const before = events.length
    agent.dispose()
    expect(events.length - before).toBe(2) // one splice for the queue, one turn/end
  })

  it('never stops DSH from disposing the agent, even when the store cannot be written', () => {
    const failing = process(join(tempDir(), 'bad\0name')).keeper
    const fresh = new FakeAgent('session-b', [])
    fresh.type(typed('x'))
    failing.watch(fresh, () => failing)
    expect(() => fresh.dispose()).not.toThrow()
    expect(fresh.queues['next-turn']).toEqual([])
  })
})
