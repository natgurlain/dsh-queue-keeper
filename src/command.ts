/**
 * The `/queue` command: list, restore or forget the messages a stop of DSH
 * dropped from this conversation's queue.
 *
 * @module @natgurlain/dsh-queue-keeper/command
 */

import type { Keeper, Listing } from './keeper.ts'
import type { LiveAgent, QueuedMessage } from './types.ts'
import { textOf } from './types.ts'

export interface Result { readonly kind: 'success' | 'error'; readonly text: string }

const USAGE = 'Use /queue to list, /queue restore [numbers] to put messages back and run them, /queue forget [numbers] to drop them.'
const SHOWN = 160

const line = (message: QueuedMessage): string => {
  const text = textOf(message)
  return text.length > SHOWN ? `${text.slice(0, SHOWN - 1)}…` : text === '' ? '(no text)' : text
}

const when = (time: number, now: number): string => {
  const minutes = Math.round((now - time) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours} h ago`
  return new Date(time).toISOString().slice(0, 10)
}

const plural = (count: number, word: string): string => `${count} ${word}${count === 1 ? '' : 's'}`

export function describe(listing: Listing, idle = false, now = Date.now()): string {
  const lines: string[] = []
  let number = 0
  if (listing.kept.length > 0) {
    lines.push('Kept when DSH stopped, not yet back in the queue:')
    for (const entry of listing.kept) lines.push(`${++number}. ${line(entry.message)} (${when(entry.at, now)})`)
  }
  if (listing.dropped.length > 0) {
    if (lines.length > 0) lines.push('')
    lines.push('Dropped from the queue when DSH stopped earlier (found in the conversation\'s log):')
    for (const drop of listing.dropped) lines.push(`${++number}. ${line(drop.message)} (${when(drop.time, now)})`)
  }
  if (number > 0) lines.push('', 'Put them back with /queue restore, or some with /queue restore 1 3; drop them with /queue forget.')
  else lines.push('Nothing is waiting to be put back.')
  if (listing.queued.length > 0) {
    const count = listing.queued.length
    lines.push('', `${plural(count, 'message')} in the queue now; ${count === 1 ? 'it is' : 'they are'} kept if DSH stops.${idle ? ' Nothing is running: /queue restore starts the queue.' : ''}`)
  }
  return lines.join('\n')
}

function numbers(words: readonly string[]): number[] | undefined {
  const picked: number[] = []
  for (const word of words) {
    if (word === 'all') continue
    if (!/^\d{1,4}$/u.test(word)) return undefined
    picked.push(Number(word))
  }
  return picked
}

export async function runQueueCommand(keeper: Keeper, agent: LiveAgent, rawInput: string): Promise<Result> {
  const [verb = '', ...rest] = rawInput.trim().toLowerCase().split(/\s+/u).filter(word => word !== '')
  if (verb === '' || verb === 'list') return { kind: 'success', text: describe(await keeper.listing(agent), agent.status === 'idle') }
  if (verb !== 'restore' && verb !== 'forget') return { kind: 'error', text: USAGE }
  const chosen = numbers(rest)
  if (chosen === undefined) return { kind: 'error', text: USAGE }
  const listing = await keeper.listing(agent)
  const count = listing.kept.length + listing.dropped.length
  const outside = chosen.filter(number => number < 1 || number > count)
  if (outside.length > 0) return { kind: 'error', text: count === 0 ? 'There is nothing to restore.' : `Choose numbers from 1 to ${count}; /queue lists them.` }
  if (verb === 'forget') {
    const forgotten = keeper.forget(agent, listing, chosen)
    return { kind: 'success', text: forgotten === 0 ? 'There is nothing to forget.' : `Forgot ${plural(forgotten, 'message')}.` }
  }
  const { back, started } = keeper.restore(agent, listing, chosen)
  if (back.length === 0) return { kind: 'success', text: started ? 'Started the queue.' : 'There is nothing to restore.' }
  return { kind: 'success', text: `Put ${plural(back.length, 'message')} back in the queue${started ? ' and started it' : '; they run after the current turn'}.` }
}
