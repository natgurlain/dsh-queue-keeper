/**
 * Keeps conversations' queued messages across a stop of DSH.
 *
 * DSH disposes an agent with `agent.cancel({ kind: 'disposed' }, { keepInbox: false })`
 * (`@deepseek-ai/dsh-agent-loop`), which clears both of its queues. No other
 * first-party caller uses that cause without `keepInbox`: the Stop button keeps
 * the queue, and removing, editing or sending a queued message goes through
 * other inbox calls. So the keeper wraps each agent's `cancel`, and on exactly
 * that call writes the typed messages still queued to its store before DSH
 * clears them. When the conversation's agent is created again, they go back
 * into its queue.
 *
 * @module @natgurlain/dsh-queue-keeper/keeper
 */

import { droppedByStop, seenIds } from './log.ts'
import type { Dropped } from './log.ts'
import type { Entry, Store } from './store.ts'
import type { LiveAgent, QueuedMessage, Target } from './types.ts'
import { isTyped } from './types.ts'

export type RestoreMode = 'queue' | 'run' | 'off'

export interface KeeperOptions {
  restore: RestoreMode
  keepDays: number
  /** This DSH process; pending entries from another one are from before a restart. */
  run: string
  now?: () => number
  warn?: (message: string, error?: unknown) => void
}

/** What `/queue` shows for one conversation. */
export interface Listing {
  queued: readonly QueuedMessage[]
  kept: readonly Entry[]
  dropped: readonly Dropped[]
}

const DAY = 24 * 60 * 60 * 1000

export class Keeper {
  /** Agents whose disposal is clearing their queues right now. */
  private readonly disposing = new WeakSet<object>()
  /** Messages this keeper put back, per agent, until they leave the queue. */
  private readonly restored = new WeakMap<object, Set<string>>()

  constructor(readonly store: Store, readonly options: KeeperOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  private queuedIn(agent: LiveAgent): { message: QueuedMessage; target: Target }[] {
    return [
      ...agent.inbox.nextStep.map(message => ({ message, target: 'next-step' as const })),
      ...agent.inbox.nextTurn.map(message => ({ message, target: 'next-turn' as const })),
    ]
  }

  // ---- the pending queue, from DSH's inbox events ----

  /** `agent/inbox/inserted`: a new or edited message is waiting. */
  inserted(agent: LiveAgent, message: QueuedMessage): void {
    if (!isTyped(message)) return
    const target: Target = agent.inbox.nextStep.some(queued => queued.id === message.id) ? 'next-step' : 'next-turn'
    const entry: Entry = { message, target, at: this.now(), seq: agent.session.seq, run: this.options.run }
    this.store.update(agent.id, record => ({ ...record, pending: [...record.pending.filter(old => old.message.id !== message.id), entry] }))
  }

  /** `agent/inbox/claimed` or `agent/inbox/discarded`: the message left the queue. */
  left(agent: LiveAgent, message: QueuedMessage): void {
    this.restored.get(agent)?.delete(message.id)
    // A disposal's clear: the messages were already moved to `kept`.
    if (!isTyped(message) || this.disposing.has(agent)) return
    if (!this.store.read(agent.id).pending.some(entry => entry.message.id === message.id)) return
    this.store.update(agent.id, record => ({ ...record, pending: record.pending.filter(entry => entry.message.id !== message.id) }))
  }

  // ---- disposal ----

  /** Wrap an agent's `cancel` so a disposal keeps its queue first. Idempotent across plugin reloads. */
  watch(agent: LiveAgent, keeper: () => Keeper | undefined): void {
    const marked = agent as LiveAgent & { [WRAPPED]?: true }
    if (marked[WRAPPED] === true) return
    const original = agent.cancel
    const cancel = function (this: LiveAgent, cause: Parameters<LiveAgent['cancel']>[0], options?: Parameters<LiveAgent['cancel']>[1]): void {
      const current = keeper()
      const disposing = cause?.kind === 'disposed' && options?.keepInbox !== true && current !== undefined
      if (disposing) {
        try {
          current.keep(this)
        } catch (error) {
          current.options.warn?.(`could not keep the queue of ${this.id}`, error)
        }
        current.disposing.add(this)
      }
      try {
        original.call(this, cause, options)
      } finally {
        if (disposing) current.disposing.delete(this)
      }
    }
    Object.defineProperty(agent, 'cancel', { value: cancel, configurable: true, writable: true })
    Object.defineProperty(agent, WRAPPED, { value: true, configurable: true })
  }

  /** Called on a disposal, before DSH clears the queues. */
  keep(agent: LiveAgent): Entry[] {
    const at = this.now()
    const seq = agent.session.seq
    const kept = this.queuedIn(agent).filter(({ message }) => isTyped(message)).map(({ message, target }) => ({ message, target, at, seq }))
    if (kept.length === 0 && this.store.read(agent.id).pending.length === 0) return []
    this.store.update(agent.id, record => ({
      ...record,
      pending: [],
      kept: [...record.kept.filter(old => !kept.some(entry => entry.message.id === old.message.id)), ...kept],
    }))
    return kept
  }

  // ---- the conversation comes back ----

  /**
   * `agent/created`: put kept messages back into the queue. Messages already
   * queued again, or sent, are dropped from the store instead.
   * @returns the messages put back.
   */
  async returned(agent: LiveAgent): Promise<QueuedMessage[]> {
    let record = this.store.read(agent.id)
    if (record.kept.length === 0 && record.pending.length === 0) return []
    const queuedIds = new Set(this.queuedIn(agent).map(({ message }) => message.id))
    // Pending entries from before a restart that are no longer queued: a stop
    // this keeper did not see (its plugin was already gone). Only a removal
    // that the log shows as a stop's clear counts; anything else was the user's.
    const earlier = record.pending.filter(entry => entry.run !== this.options.run && !queuedIds.has(entry.message.id))
    let events: readonly LogEvent[] = []
    if (earlier.length > 0) events = await agent.session.readEvents()
    else if (record.kept.length > 0) events = await agent.session.readEvents(Math.max(0, Math.min(...record.kept.map(entry => entry.seq))))
    const dropped = new Set(earlier.length > 0 ? droppedByStop(events).map(drop => drop.message.id) : [])
    const missed = earlier.filter(entry => dropped.has(entry.message.id))
    record = this.store.update(agent.id, current => ({
      ...current,
      pending: current.pending.filter(entry => entry.run === this.options.run || queuedIds.has(entry.message.id)),
      kept: [...current.kept, ...missed.filter(entry => !current.kept.some(old => old.message.id === entry.message.id))],
    }))

    const expired = this.now() - this.options.keepDays * DAY
    const handled = seenAfter(events, record.kept)
    const waiting = record.kept.filter(entry => entry.at >= expired && !queuedIds.has(entry.message.id) && !handled.has(entry.message.id))
    const stale = record.kept.filter(entry => !waiting.includes(entry))
    if (stale.length > 0) this.store.update(agent.id, current => ({ ...current, kept: current.kept.filter(entry => !stale.some(old => old.message.id === entry.message.id)) }))
    if (this.options.restore === 'off' || waiting.length === 0) return []
    return this.putBack(agent, waiting, this.options.restore === 'run')
  }

  /**
   * Put entries back into the agent's queue, in their old order (steering
   * first, as DSH would have taken it first), and forget them.
   * @param start - wake the agent, so an idle conversation runs them now.
   */
  putBack(agent: LiveAgent, entries: readonly Entry[], start: boolean): QueuedMessage[] {
    const ordered = [...entries.filter(entry => entry.target === 'next-step'), ...entries.filter(entry => entry.target === 'next-turn')]
    const back: QueuedMessage[] = []
    const mine = this.restored.get(agent) ?? new Set<string>()
    this.restored.set(agent, mine)
    try {
      for (const { message } of ordered) {
        mine.add(message.id)
        if (start) agent.followup(message)
        else agent.inbox.append('next-turn', message)
        back.push(message)
      }
    } finally {
      const ids = new Set(back.map(message => message.id))
      if (ids.size > 0) this.store.update(agent.id, record => ({ ...record, kept: record.kept.filter(entry => !ids.has(entry.message.id)) }))
    }
    return back
  }

  /**
   * DSH's session auto-resume sends a message that continues the turn a stop
   * interrupted. Messages put back belong after that turn, so its message is
   * moved ahead of them.
   */
  continuation(agent: LiveAgent, message: QueuedMessage): void {
    if (message.source.kind !== 'session-auto-resume') return
    const mine = this.restored.get(agent)
    if (mine === undefined || mine.size === 0) return
    const queue = agent.inbox.nextTurn
    const at = queue.findIndex(queued => queued.id === message.id)
    if (at <= 0 || !queue.slice(0, at).some(queued => mine.has(queued.id))) return
    if (agent.inbox.remove(message.id)) agent.inbox.prepend('next-turn', message)
  }

  // ---- /queue ----

  async listing(agent: LiveAgent): Promise<Listing> {
    const record = this.store.read(agent.id)
    const queued = this.queuedIn(agent).map(({ message }) => message).filter(isTyped)
    const known = new Set([...record.kept.map(entry => entry.message.id), ...record.forgotten, ...queued.map(message => message.id)])
    const dropped = droppedByStop(await agent.session.readEvents()).filter(drop => !known.has(drop.message.id))
    return { queued, kept: record.kept, dropped }
  }

  /**
   * `/queue restore`: put the chosen messages back and, if the conversation is
   * idle, start its queue.
   * @param chosen - 1-based numbers from the listing; empty means all.
   */
  restore(agent: LiveAgent, listing: Listing, chosen: readonly number[]): { back: QueuedMessage[]; started: boolean } {
    const all: Entry[] = [
      ...listing.kept,
      ...listing.dropped.map(drop => ({ message: drop.message, target: drop.target, at: drop.time, seq: drop.seq })),
    ]
    const picked = chosen.length === 0 ? all : chosen.map(number => all[number - 1]).filter(entry => entry !== undefined)
    const idle = agent.status === 'idle'
    if (picked.length > 0) {
      return { back: this.putBack(agent, picked, idle), started: idle }
    }
    // Nothing to put back: start a queue that a Stop or a restore left parked.
    const parked = agent.inbox.nextTurn.filter(isTyped)
    if (!idle || parked.length === 0) return { back: [], started: false }
    for (const message of parked) agent.inbox.remove(message.id)
    for (const message of parked) agent.followup(message)
    return { back: [], started: true }
  }

  /** `/queue forget`: stop offering the chosen messages. */
  forget(agent: LiveAgent, listing: Listing, chosen: readonly number[]): number {
    const all = [...listing.kept.map(entry => entry.message.id), ...listing.dropped.map(drop => drop.message.id)]
    const ids = new Set(chosen.length === 0 ? all : chosen.map(number => all[number - 1]).filter(id => id !== undefined))
    if (ids.size === 0) return 0
    this.store.update(agent.id, record => ({
      ...record,
      kept: record.kept.filter(entry => !ids.has(entry.message.id)),
      forgotten: [...new Set([...record.forgotten, ...listing.dropped.map(drop => drop.message.id).filter(id => ids.has(id))])],
    }))
    return ids.size
  }

  /** Forget kept messages older than `keepDays` in conversations that never came back. */
  prune(): void {
    const expired = this.now() - this.options.keepDays * DAY
    for (const sessionId of this.store.sessions()) {
      const record = this.store.read(sessionId)
      if (record.kept.some(entry => entry.at < expired) || record.pending.some(entry => entry.at < expired)) {
        this.store.update(sessionId, current => ({
          ...current,
          kept: current.kept.filter(entry => entry.at >= expired),
          pending: current.pending.filter(entry => entry.at >= expired),
        }))
      }
    }
  }
}

type LogEvent = Parameters<typeof seenIds>[0][number]

/** Ids queued again or sent after each entry was kept. */
function seenAfter(events: readonly LogEvent[], entries: readonly Entry[]): Set<string> {
  const handled = new Set<string>()
  for (const entry of entries) {
    if (seenIds(events.filter(event => event.seq >= entry.seq)).has(entry.message.id)) handled.add(entry.message.id)
  }
  return handled
}

const WRAPPED = Symbol.for('@natgurlain/dsh-queue-keeper/wrapped')
