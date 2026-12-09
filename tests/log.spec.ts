/**
 * Recorded event sequences. The first is the one from 2026-12-08 that lost
 * three queued messages (texts replaced): the user pressed Stop, the queue
 * stayed parked, and the app quit five seconds later.
 */

import { describe, expect, it } from 'vitest'
import { droppedByStop, seenIds } from '../src/log.ts'
import type { LogEvent, QueuedMessage } from '../src/types.ts'

const message = (id: string, kind = 'user'): QueuedMessage => ({ id, role: 'user', content: [{ type: 'text', text: `text of ${id}` }], source: { kind } })

/** Turn compact rows into log events with consecutive seqs. */
function log(...rows: [string, unknown?][]): LogEvent[] {
  return rows.map(([type, data], seq) => ({ type, seq: 2_030 + seq, time: 1_796_730_400_000 + seq * 1_000, data: data ?? {} }))
}
const splice = (target: string, start: number, removedCount: number, inserted: QueuedMessage[], outcome?: 'canceled'): [string, unknown] =>
  ['agent/inbox/spliced', { target, start, ...removedCount === 0 ? {} : { removedCount }, inserted, ...outcome === undefined ? {} : { outcome } }]

const A = message('9e1f1c2a'), B = message('1b7d33e0'), C = message('c2a8f7b1')

describe('droppedByStop', () => {
  it('finds the messages a quit after Stop dropped (2026-12-08)', () => {
    const events = log(
      splice('next-turn', 0, 0, [A]), splice('next-turn', 1, 0, [B]), splice('next-turn', 2, 0, [C]),
      ['step/start', { turn: 13, step: 24 }], ['user/message', message('d3111ecf', 'time-context')],
      ['assistant/attempt', { turn: 13, step: 24, stream: [] }], ['step/end', { turn: 13, step: 24 }],
      ['turn/end', { turn: 13, reason: { kind: 'aborted', reason: { kind: 'user' } } }],
      ['workspace/changes', { turn: 13 }],
      splice('next-turn', 0, 3, [], 'canceled'),
      ['job/settled', { jobId: 'bash-2c90380baadc40c5' }],
      ['session/end-seed', {}],
      splice('next-turn', 0, 0, [message('9b108351')]), ['turn/start', { turn: 14 }],
    )
    const dropped = droppedByStop(events)
    expect(dropped.map(drop => drop.message.id)).toEqual([A.id, B.id, C.id])
    expect(dropped.every(drop => !drop.duringTurn && drop.target === 'next-turn')).toBe(true)
  })

  it('finds a queue cleared while a turn ran: steering first, then the queued turns', () => {
    const events = log(
      ['turn/start', { turn: 3 }], splice('next-turn', 0, 0, [A]), splice('next-step', 0, 0, [B]),
      splice('next-step', 0, 1, [], 'canceled'), splice('next-turn', 0, 1, [], 'canceled'),
      ['tool/result', {}], ['step/end', { turn: 3, step: 2 }],
      ['turn/end', { turn: 3, reason: { kind: 'aborted', reason: { kind: 'disposed' } } }],
      ['session/end-seed', {}],
    )
    const dropped = droppedByStop(events)
    expect(dropped.map(drop => [drop.message.id, drop.target])).toEqual([[B.id, 'next-step'], [A.id, 'next-turn']])
    expect(dropped.every(drop => drop.duringTurn)).toBe(true)
  })

  it('ignores a message the user removed from the middle of the queue (seq 3393 of the same log)', () => {
    const events = log(splice('next-turn', 0, 0, [A]), splice('next-turn', 1, 0, [B]), ['step/start', {}],
      splice('next-turn', 1, 1, [], 'canceled'), ['assistant/message', {}], ['session/end-seed', {}])
    expect(droppedByStop(events)).toEqual([])
  })

  it('ignores the last queued message removed while the conversation went on', () => {
    const events = log(splice('next-turn', 0, 0, [A]), splice('next-turn', 0, 1, [], 'canceled'),
      splice('next-turn', 0, 0, [B]), ['turn/start', {}], ['session/end-seed', {}])
    expect(droppedByStop(events)).toEqual([])
  })

  it('ignores "send now" and edits, which queue the same id again', () => {
    const edited = { ...A, content: [{ type: 'text', text: 'edited' }] }
    const events = log(splice('next-turn', 0, 0, [A]), splice('next-turn', 0, 1, [edited], 'canceled'),
      splice('next-turn', 0, 1, [], 'canceled'), splice('next-step', 0, 0, [edited]), ['session/end-seed', {}])
    expect(droppedByStop(events)).toEqual([])
  })

  it('ignores a clear in the running process (no restart yet), sent messages, and messages queued again later', () => {
    expect(droppedByStop(log(splice('next-turn', 0, 0, [A]), splice('next-turn', 0, 1, [], 'canceled')))).toEqual([])
    expect(droppedByStop(log(splice('next-turn', 0, 0, [A]), splice('next-turn', 0, 1, []), ['user/message', A]))).toEqual([])
    expect(droppedByStop(log(splice('next-turn', 0, 0, [A]), splice('next-turn', 0, 1, [], 'canceled'),
      ['session/end-seed', {}], splice('next-turn', 0, 0, [A])))).toEqual([])
  })

  it('ignores what a person did not type', () => {
    const injected = message('a1', 'agent-instructions')
    const events = log(splice('next-step', 0, 0, [injected]), splice('next-step', 0, 1, [], 'canceled'), ['session/end-seed', {}])
    expect(droppedByStop(events)).toEqual([])
  })
})

describe('seenIds', () => {
  it('collects messages queued or sent', () => {
    expect([...seenIds(log(splice('next-turn', 0, 0, [A]), ['user/message', B]))]).toEqual([A.id, B.id])
  })
})
