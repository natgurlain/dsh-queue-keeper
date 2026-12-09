import { readdirSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { describe as describeListing, runQueueCommand } from '../src/command.ts'
import { apply, storeDir } from '../src/index.ts'
import { Store } from '../src/store.ts'
import { FakeAgent, process, tempDir, typed } from './support.ts'

type Listener = (payload: { agent: FakeAgent; message?: unknown }) => unknown

/** The plugin in a stand-in for DSH's context; the smoke test runs it in the real one. */
function mount(dir: string, agents: FakeAgent[] = []) {
  const listeners = new Map<string, Listener>()
  const commands: { name: string; handler: (invocation: { agent: FakeAgent; rawInput: string }) => Promise<{ kind: string; text?: string }> }[] = []
  const ctx = {
    agents: { list: () => agents },
    logger: { warn: () => {}, info: () => {} },
    on: (name: string, listener: Listener) => { listeners.set(name, listener) },
    inject: (_names: string[], callback: (inner: unknown) => void) => callback({ commands: { register: (command: typeof commands[number]) => commands.push(command) } }),
  }
  apply(ctx as unknown as Context, { dir })
  const hook = (agent: FakeAgent): FakeAgent => {
    agent.hooks = {
      inserted: (it, message) => listeners.get('agent/inbox/inserted')!({ agent: it, message }),
      claimed: (it, message) => listeners.get('agent/inbox/claimed')!({ agent: it, message }),
      discarded: (it, message) => listeners.get('agent/inbox/discarded')!({ agent: it, message }),
    }
    return agent
  }
  return {
    commands,
    hook,
    created: async (agent: FakeAgent) => { hook(agent); await listeners.get('agent/created')!({ agent }) },
    run: (agent: FakeAgent, line: string) => commands[0]!.handler({ agent, rawInput: line }),
  }
}

describe('the plugin', () => {
  it('watches the conversations already open and the ones created later', async () => {
    const dir = tempDir()
    const open = new FakeAgent('open', [])
    const dsh = mount(dir, [open])
    dsh.hook(open)
    open.type(typed('queued in an open conversation'))
    open.dispose()
    expect(new Store(dir).read('open').kept).toHaveLength(1)

    const later = new FakeAgent('later', [])
    await dsh.created(later)
    later.type(typed('queued later'))
    later.dispose()
    expect(new Store(dir).read('later').kept).toHaveLength(1)
  })

  it('puts the queue back when the conversation is created again', async () => {
    const dir = tempDir()
    const dsh = mount(dir)
    const agent = new FakeAgent('chat', [])
    await dsh.created(agent)
    agent.type(typed('first'))
    agent.claim()
    agent.type(typed('second'))
    agent.dispose()

    const again = mount(dir)
    const back = new FakeAgent('chat', agent.log)
    back.record('session/end-seed', {})
    await again.created(back)
    expect(back.inbox.nextTurn.map(message => message.content[0]?.text)).toEqual(['second'])
    expect(readdirSync(dir)).toEqual(['chat.json'])
  })

  it('registers /queue', async () => {
    const dir = tempDir()
    const dsh = mount(dir)
    expect(dsh.commands.map(command => command.name)).toEqual(['queue'])
    const agent = new FakeAgent('chat', [])
    await dsh.created(agent)
    expect(await dsh.run(agent, '')).toEqual({ kind: 'success', text: 'Nothing is waiting to be put back.' })
    expect((await dsh.run(agent, ' sideways')).kind).toBe('error')
  })

  it('keeps its store in the DSH home', () => {
    expect(storeDir({}, { DSH_HOME: '/tmp/dsh-home' })).toBe('/tmp/dsh-home/queue-keeper')
    expect(storeDir({ dir: '/elsewhere' }, { DSH_HOME: '/tmp/dsh-home' })).toBe('/elsewhere')
  })
})

describe('/queue', () => {
  async function lostTwo() {
    const dir = tempDir()
    const first = process(dir)
    const agent = first.attach(new FakeAgent('chat', []))
    agent.type(typed('older'))
    agent.claim()
    agent.type(typed('fix the chart'))
    agent.type(typed('x'.repeat(300)))
    // Before the plugin was installed: dropped, found only in the log.
    agent.hooks = {}
    Object.defineProperty(agent, 'cancel', { value: FakeAgent.prototype.cancel, configurable: true, writable: true })
    agent.dispose()
    const after = process(dir, { restore: 'off' })
    const back = after.attach(new FakeAgent('chat', agent.log))
    back.record('session/end-seed', {})
    return { ...after, agent: back }
  }

  it('lists what the log shows a stop dropped', async () => {
    const { keeper, agent } = await lostTwo()
    const text = (await runQueueCommand(keeper, agent, '')).text
    expect(text).toContain('Dropped from the queue when DSH stopped earlier')
    expect(text).toMatch(/^1\. fix the chart \(/mu)
    expect(text).toMatch(/^2\. x{159}… \(/mu)
  })

  it('restores chosen messages and starts the idle conversation', async () => {
    const { keeper, agent } = await lostTwo()
    expect(await runQueueCommand(keeper, agent, 'restore 1')).toEqual({ kind: 'success', text: 'Put 1 message back in the queue and started it.' })
    expect(agent.inbox.nextTurn.map(message => message.content[0]?.text)).toEqual(['fix the chart'])
    expect(agent.wakes).toBe(1)
    // It is no longer offered.
    expect((await keeper.listing(agent)).dropped).toHaveLength(1)
    expect(await runQueueCommand(keeper, agent, 'restore 5')).toEqual({ kind: 'error', text: 'Choose numbers from 1 to 1; /queue lists them.' })
  })

  it('restores into a running conversation after its current turn', async () => {
    const { keeper, agent } = await lostTwo()
    agent.status = 'running'
    expect((await runQueueCommand(keeper, agent, 'restore')).text).toBe('Put 2 messages back in the queue; they run after the current turn.')
    expect(agent.wakes).toBe(0)
  })

  it('forgets messages', async () => {
    const { keeper, agent } = await lostTwo()
    expect((await runQueueCommand(keeper, agent, 'forget 2')).text).toBe('Forgot 1 message.')
    expect((await keeper.listing(agent)).dropped).toHaveLength(1)
    expect((await runQueueCommand(keeper, agent, 'forget all')).text).toBe('Forgot 1 message.')
    expect((await runQueueCommand(keeper, agent, '')).text).toBe('Nothing is waiting to be put back.')
  })

  it('starts a parked queue when there is nothing to restore', async () => {
    const dir = tempDir()
    const { keeper, attach } = process(dir)
    const agent = attach(new FakeAgent('chat', []))
    agent.type(typed('one'))
    agent.type(typed('two'))
    expect((await runQueueCommand(keeper, agent, 'restore')).text).toBe('Started the queue.')
    expect(agent.inbox.nextTurn.map(message => message.content[0]?.text)).toEqual(['one', 'two'])
    expect(agent.wakes).toBe(2)
    expect(describeListing({ queued: [agent.inbox.nextTurn[0]!], kept: [], dropped: [] }, true)).toBe('Nothing is waiting to be put back.\n\n1 message in the queue now; it is kept if DSH stops. Nothing is running: /queue restore starts the queue.')
  })
})
