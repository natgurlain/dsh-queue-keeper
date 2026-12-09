/**
 * The parts of DSH's agent, inbox and session log this plugin uses, as plain
 * structural types. DSH's own `Agent` and `UserMessage` satisfy them.
 *
 * @module @natgurlain/dsh-queue-keeper/types
 */

/** The two queues of an agent's inbox: whole turns, and input for the next step. */
export type Target = 'next-turn' | 'next-step'

/** A message waiting in a queue, as DSH stores it in the session log. */
export interface QueuedMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly { readonly type: string; readonly text?: string }[]
  readonly source: { readonly kind: string }
}

/** One session log record. */
export interface LogEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: unknown
}

/** `agent/inbox/spliced`: one change to a queue. */
export interface Splice {
  readonly target: Target
  readonly start: number
  readonly removedCount?: number
  readonly inserted: readonly QueuedMessage[]
  readonly outcome?: 'canceled'
}

export interface Inbox {
  readonly nextTurn: readonly QueuedMessage[]
  readonly nextStep: readonly QueuedMessage[]
  append(target: Target, message: QueuedMessage): void
  prepend(target: Target, message: QueuedMessage): void
  remove(messageId: string): boolean
}

export interface CancelCause { readonly kind: string }
export interface CancelOptions { readonly keepInbox?: boolean | undefined }

/** A live conversation agent. Its id is its session's id. */
export interface LiveAgent {
  readonly id: string
  readonly status: 'idle' | 'running'
  readonly inbox: Inbox
  readonly session: {
    readonly seq: number
    readEvents(fromSeq?: number, toSeqExclusive?: number): Promise<readonly LogEvent[]>
  }
  cancel(cause: CancelCause, options?: CancelOptions): void
  followup(message: QueuedMessage): void
}

/** Only what a person typed is kept; subagents' and plugins' queued input is theirs to resend. */
export const isTyped = (message: QueuedMessage): boolean => message.source.kind === 'user'

/** The text of a message, for listing it. */
export function textOf(message: QueuedMessage): string {
  const text = message.content.filter(part => part.type === 'text').map(part => part.text ?? '').join(' ').replace(/\s+/gu, ' ').trim()
  const others = message.content.filter(part => part.type !== 'text').length
  return others === 0 ? text : `${text}${text === '' ? '' : ' '}[+${others} attachment${others === 1 ? '' : 's'}]`
}
