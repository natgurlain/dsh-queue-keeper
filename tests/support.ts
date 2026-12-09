/**
 * A stand-in for a DSH agent whose inbox behaves like `ReactLoopInbox` in
 * `@deepseek-ai/dsh-agent-loop` 0.2.3-alpha.4: every change is logged as
 * `agent/inbox/spliced`, removals other than claims carry `outcome: "canceled"`,
 * and the live events fire in the same order (discarded, then inserted).
 * `scripts/smoke-dsh.mjs` runs the plugin against the real thing.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { onTestFinished } from 'vitest'
import { Keeper } from '../src/keeper.ts'
import type { KeeperOptions } from '../src/keeper.ts'
import { Store } from '../src/store.ts'
import type { CancelCause, CancelOptions, LiveAgent, LogEvent, QueuedMessage, Splice, Target } from '../src/types.ts'

let ids = 0
export const typed = (text: string, kind = 'user'): QueuedMessage => ({ id: `m${++ids}`, role: 'user', content: [{ type: 'text', text }], source: { kind } })

export interface Hooks {
  inserted?(agent: FakeAgent, message: QueuedMessage): void
  claimed?(agent: FakeAgent, message: QueuedMessage): void
  discarded?(agent: FakeAgent, message: QueuedMessage): void
}

export class FakeAgent implements LiveAgent {
  status: 'idle' | 'running' = 'idle'
  readonly queues: Record<Target, QueuedMessage[]> = { 'next-turn': [], 'next-step': [] }
  wakes = 0

  /** A conversation whose log is `log`; a restart is a new FakeAgent over the same log. */
  constructor(readonly id: string, readonly log: LogEvent[], public hooks: Hooks = {}) {
    for (const event of log) {
      if (event.type !== 'agent/inbox/spliced') continue
      const { target, start, removedCount, inserted } = event.data as Splice
      this.queues[target].splice(start, removedCount ?? 0, ...inserted)
    }
  }

  readonly session = {
    get seq(): number { return this.owner.log.length },
    owner: this as FakeAgent,
    readEvents: async (from = 0): Promise<readonly LogEvent[]> => this.log.filter(event => event.seq >= from),
  }

  record(type: string, data: unknown): void {
    this.log.push({ type, seq: this.log.length, time: 1_000 + this.log.length, data })
  }

  private mutate(target: Target, start: number, removedCount: number, inserted: QueuedMessage[], canceled: boolean): QueuedMessage[] {
    const queue = this.queues[target]
    const at = Math.min(Math.max(start, 0), queue.length)
    const count = Math.min(removedCount, queue.length - at)
    if (count === 0 && inserted.length === 0) return []
    const removed = queue.splice(at, count, ...inserted)
    this.record('agent/inbox/spliced', { target, start: at, ...count === 0 ? {} : { removedCount: count }, inserted, ...canceled && count > 0 ? { outcome: 'canceled' } : {} })
    if (canceled) for (const message of removed) this.hooks.discarded?.(this, message)
    for (const message of inserted) this.hooks.inserted?.(this, message)
    return removed
  }

  readonly inbox = {
    agent: this as FakeAgent,
    get nextTurn(): readonly QueuedMessage[] { return [...this.agent.queues['next-turn']] },
    get nextStep(): readonly QueuedMessage[] { return [...this.agent.queues['next-step']] },
    append: (target: Target, message: QueuedMessage): void => { this.mutate(target, Infinity, 0, [message], true) },
    prepend: (target: Target, message: QueuedMessage): void => { this.mutate(target, 0, 0, [message], true) },
    remove: (id: string): boolean => {
      for (const target of ['next-turn', 'next-step'] as const) {
        const index = this.queues[target].findIndex(message => message.id === id)
        if (index >= 0) { this.mutate(target, index, 1, [], true); return true }
      }
      return false
    },
    replace: (id: string, message: QueuedMessage): boolean => {
      for (const target of ['next-turn', 'next-step'] as const) {
        const index = this.queues[target].findIndex(queued => queued.id === id)
        if (index >= 0) { this.mutate(target, index, 1, [message], true); return true }
      }
      return false
    },
    clear: (): void => {
      this.mutate('next-step', 0, this.queues['next-step'].length, [], true)
      this.mutate('next-turn', 0, this.queues['next-turn'].length, [], true)
    },
  }

  cancel(cause: CancelCause, options: CancelOptions = {}): void {
    if (options.keepInbox !== true) this.inbox.clear()
    if (this.status === 'running') {
      this.record('turn/end', { turn: 1, reason: { kind: 'aborted', reason: { kind: cause.kind } } })
      this.status = 'idle'
    }
  }

  followup(message: QueuedMessage): void {
    this.mutate('next-turn', Infinity, 0, [message], false)
    this.wakes += 1
  }

  /** The user types while a turn runs: the message waits in the queue. */
  type(message: QueuedMessage): void {
    this.mutate('next-turn', Infinity, 0, [message], false)
  }

  /** "Send now": DSH removes the queued message and steers it into the running turn. */
  steer(id: string): void {
    const message = this.queues['next-turn'].find(queued => queued.id === id)!
    this.inbox.remove(id)
    this.mutate('next-step', Infinity, 0, [message], false)
  }

  /** A turn starts and takes the head of the queue. */
  claim(): QueuedMessage | undefined {
    const [message] = this.mutate('next-turn', 0, 1, [], false)
    if (message === undefined) return undefined
    this.status = 'running'
    this.hooks.claimed?.(this, message)
    this.record('turn/start', { turn: 1 })
    this.record('user/message', message)
    return message
  }

  /** DSH stops: the agent loop's teardown. */
  dispose(): void {
    this.cancel({ kind: 'disposed' }, { keepInbox: false })
  }
}

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'queue-keeper-test-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** A keeper for one DSH process, with its listeners attached to agents through `hooks`. */
export function process(dir: string, options: Partial<KeeperOptions> = {}): { keeper: Keeper; hooks: Hooks; store: Store; attach: (agent: FakeAgent) => FakeAgent } {
  const store = new Store(dir)
  const keeper = new Keeper(store, { restore: 'queue', keepDays: 30, run: `run-${++ids}`, ...options })
  const hooks: Hooks = {
    inserted: (agent, message) => { keeper.inserted(agent, message); keeper.continuation(agent, message) },
    claimed: (agent, message) => { keeper.left(agent, message) },
    discarded: (agent, message) => { keeper.left(agent, message) },
  }
  const attach = (agent: FakeAgent): FakeAgent => {
    agent.hooks = hooks
    keeper.watch(agent, () => keeper)
    return agent
  }
  return { keeper, hooks, store, attach }
}
