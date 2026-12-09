/**
 * One small JSON file per conversation under `<DSH home>/queue-keeper`.
 *
 * Every write is synchronous and atomic (a temporary file renamed over the old
 * one), because the write that matters most happens while DSH is stopping.
 * The files hold what the user typed, so they are readable by the user only.
 *
 * @module @natgurlain/dsh-queue-keeper/store
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { QueuedMessage, Target } from './types.ts'

export interface Entry {
  readonly message: QueuedMessage
  readonly target: Target
  /** When it was queued (pending) or kept from a stop (kept), in ms. */
  readonly at: number
  /** The session's log length at that moment; later events are read from here. */
  readonly seq: number
  /** Which DSH process recorded a pending entry. */
  readonly run?: string
}

export interface Record {
  readonly version: 1
  readonly sessionId: string
  /** The conversation's queued typed messages, as last seen. */
  readonly pending: readonly Entry[]
  /** Messages a stop of DSH dropped, waiting for the conversation to return. */
  readonly kept: readonly Entry[]
  /** Ids the user chose not to restore; they are no longer offered. */
  readonly forgotten: readonly string[]
}

const empty = (sessionId: string): Record => ({ version: 1, sessionId, pending: [], kept: [], forgotten: [] })
const SAFE_ID = /^[\w.-]{1,200}$/u

export class Store {
  constructor(readonly dir: string) {}

  private file(sessionId: string): string | undefined {
    return SAFE_ID.test(sessionId) && sessionId !== '.' && sessionId !== '..' ? join(this.dir, `${sessionId}.json`) : undefined
  }

  read(sessionId: string): Record {
    const file = this.file(sessionId)
    if (file === undefined) return empty(sessionId)
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<Record>
      if (parsed.version !== 1 || parsed.sessionId !== sessionId) return empty(sessionId)
      return {
        version: 1,
        sessionId,
        pending: Array.isArray(parsed.pending) ? parsed.pending : [],
        kept: Array.isArray(parsed.kept) ? parsed.kept : [],
        forgotten: Array.isArray(parsed.forgotten) ? parsed.forgotten : [],
      }
    } catch {
      return empty(sessionId)
    }
  }

  /** Change one conversation's record; an empty record removes its file. */
  update(sessionId: string, change: (record: Record) => Record): Record {
    const file = this.file(sessionId)
    const next = change(this.read(sessionId))
    if (file === undefined) return next
    if (next.pending.length === 0 && next.kept.length === 0 && next.forgotten.length === 0) {
      rmSync(file, { force: true })
      return next
    }
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const temporary = join(this.dir, `.${sessionId}.${randomUUID()}.tmp`)
    try {
      writeFileSync(temporary, `${JSON.stringify(next)}\n`, { mode: 0o600 })
      renameSync(temporary, file)
    } catch (error) {
      rmSync(temporary, { force: true })
      throw error
    }
    return next
  }

  /** Conversations that have a record. */
  sessions(): string[] {
    try {
      return readdirSync(this.dir).filter(name => name.endsWith('.json') && !name.startsWith('.')).map(name => name.slice(0, -'.json'.length))
    } catch {
      return []
    }
  }
}
