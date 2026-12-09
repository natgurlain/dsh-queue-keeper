/**
 * What a conversation's session log says about its queued messages.
 *
 * DSH logs every queue change as `agent/inbox/spliced`. A message that was sent
 * is claimed (a removal without an outcome) and becomes `user/message` with the
 * same id. Every other removal carries `outcome: "canceled"`: the user removing
 * or editing a queued message, "send now", and the `clear()` that disposing an
 * agent runs. Edits and "send now" insert the same id again.
 *
 * @module @natgurlain/dsh-queue-keeper/log
 */

import type { LogEvent, QueuedMessage, Splice, Target } from './types.ts'
import { isTyped } from './types.ts'

const isSplice = (event: LogEvent): event is LogEvent & { data: Splice } => event.type === 'agent/inbox/spliced'

/** Ids that entered a queue again, or were sent, in these events. */
export function seenIds(events: readonly LogEvent[]): Set<string> {
  const ids = new Set<string>()
  for (const event of events) {
    if (isSplice(event)) for (const message of event.data.inserted) ids.add(message.id)
    else if (event.type === 'user/message') {
      const id = (event.data as { id?: unknown }).id
      if (typeof id === 'string') ids.add(id)
    }
  }
  return ids
}

/** After a stop, these mean the conversation went on: new input, or a new turn or step. */
const GOES_ON = new Set(['agent/inbox/spliced', 'turn/start', 'step/start', 'user/message', 'command/run'])

export interface Dropped {
  readonly message: QueuedMessage
  readonly target: Target
  /** The seq of the splice that removed it. */
  readonly seq: number
  readonly time: number
  /** True when the turn that was running then ended with cause `disposed`; otherwise the queue was parked. */
  readonly duringTurn: boolean
}

/**
 * Typed messages that a stop of DSH most likely dropped: removed together with
 * the rest of the queue in canceled splices that left both queues empty, after
 * which the conversation did not go on until DSH started it again
 * (`session/end-seed`), and never queued again or sent.
 *
 * A user who removed the last queued message right before quitting leaves the
 * same trace, so this is for listing, not for sending on its own.
 * @param events - a whole session log, in order.
 */
export function droppedByStop(events: readonly LogEvent[]): Dropped[] {
  const queues: Record<Target, QueuedMessage[]> = { 'next-turn': [], 'next-step': [] }
  /** Removals of the clear being looked at: the splices since the queue was last non-empty. */
  let removals: { message: QueuedMessage; target: Target; seq: number; time: number }[] = []
  let candidate: { at: number; removals: typeof removals } | undefined
  const found: Dropped[] = []
  for (let index = 0; index < events.length; index++) {
    const event = events[index]!
    if (candidate !== undefined) {
      if (event.type === 'session/end-seed') {
        const duringTurn = events.slice(candidate.at, index).some(later => later.type === 'turn/end'
          && ((later.data as { reason?: { kind?: string; reason?: { kind?: string } } }).reason?.reason?.kind === 'disposed'))
        for (const removal of candidate.removals) found.push({ ...removal, duringTurn })
        candidate = undefined
      } else if (GOES_ON.has(event.type)) candidate = undefined
    }
    if (!isSplice(event)) continue
    const { target, start, inserted, outcome } = event.data
    const removed = queues[target].splice(start, event.data.removedCount ?? 0, ...inserted)
    if (outcome !== 'canceled' || removed.length === 0) {
      removals = []
      continue
    }
    const back = new Set(inserted.map(message => message.id))
    const cleared = start === 0 && inserted.length === 0 && queues[target].length === 0
    if (!cleared) {
      removals = []
      continue
    }
    removals.push(...removed.filter(message => !back.has(message.id)).map(message => ({ message, target, seq: event.seq, time: event.time })))
    // DSH clears next-step, then next-turn; the clear is whole once both are empty.
    if (queues['next-turn'].length === 0 && queues['next-step'].length === 0 && removals.length > 0) {
      candidate = { at: index + 1, removals }
      removals = []
    }
  }
  const lastSeen = new Map<string, number>()
  for (const event of events) for (const id of seenIds([event])) lastSeen.set(id, event.seq)
  return found.filter(drop => isTyped(drop.message) && (lastSeen.get(drop.message.id) ?? -1) < drop.seq)
}
