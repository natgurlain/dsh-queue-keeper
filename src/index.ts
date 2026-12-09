/**
 * `@natgurlain/dsh-queue-keeper`: the messages queued in a conversation
 * survive a stop of DSH. When DSH disposes a conversation's agent (the app
 * quits, `dsh web` restarts, a plugin reload), the typed messages still
 * waiting in its queue are kept, and they go back into the queue when the
 * conversation returns.
 *
 * @module @natgurlain/dsh-queue-keeper
 */

import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-commands'
import { runQueueCommand } from './command.ts'
import { Keeper } from './keeper.ts'
import type { RestoreMode } from './keeper.ts'
import { Store } from './store.ts'
import type { LiveAgent, QueuedMessage } from './types.ts'

export const name = 'queue-keeper'
export const inject = ['agents']

export interface Config {
  restore?: RestoreMode
  keepDays?: number
  dir?: string
}

export const Config: z<Config> = z.object({
  restore: z.union(['queue', 'run', 'off'] as const).default('queue')
    .description('When a conversation returns: put kept messages back in its queue (queue), also start them if nothing is running (run), or leave them for /queue restore (off).'),
  keepDays: z.natural().min(1).max(365).default(30).description('Forget kept messages of a conversation that has not returned after this many days.'),
  dir: z.string().description('Where kept messages are stored; by default <DSH home>/queue-keeper.'),
})

/** One per process, shared by reloads of this plugin: the agents' wrapped `cancel` asks it for the current keeper. */
interface Shared { run: string; keeper?: Keeper }
const SHARED = Symbol.for('@natgurlain/dsh-queue-keeper')
const shared = ((globalThis as { [SHARED]?: Shared })[SHARED] ??= { run: randomUUID() })

export function storeDir(config: Config, env: NodeJS.ProcessEnv = process.env): string {
  if (config.dir !== undefined && config.dir.trim() !== '') return config.dir
  const home = env['DSH_HOME']?.trim()
  return join(home === undefined || home === '' ? join(homedir(), '.dsh') : home, 'queue-keeper')
}

export function apply(ctx: Context, config: Config): void {
  const settings = Config(config) as Required<Pick<Config, 'restore' | 'keepDays'>> & Config
  const warn = (message: string, error?: unknown): void => { ctx.logger.warn(`queue-keeper: ${message}${error === undefined ? '' : `: ${String(error)}`}`) }
  const keeper = new Keeper(new Store(storeDir(settings)), { restore: settings.restore, keepDays: settings.keepDays, run: shared.run, warn })
  shared.keeper = keeper
  // Left in place when this plugin stops: DSH may stop it before the agents,
  // and their disposal is exactly when the queue has to be kept. A reload
  // replaces it.
  const current = (): Keeper | undefined => shared.keeper
  const live = (agent: unknown): LiveAgent => agent as LiveAgent
  const safely = (what: string, work: () => void): void => {
    try { work() } catch (error) { warn(what, error) }
  }

  try { keeper.prune() } catch (error) { warn('could not tidy the store', error) }
  for (const agent of ctx.agents.list()) safely('could not watch a conversation', () => keeper.watch(live(agent), current))

  ctx.on('agent/created', async ({ agent }) => {
    const it = live(agent)
    safely('could not watch a conversation', () => keeper.watch(it, current))
    try {
      const back = await keeper.returned(it)
      if (back.length > 0) ctx.logger.info(`queue-keeper: put ${back.length} queued message(s) back into ${it.id}`)
    } catch (error) {
      // The messages stay kept; /queue restore can still put them back.
      warn(`could not put the queue of ${it.id} back`, error)
    }
    return undefined
  })
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    safely('could not record a queued message', () => keeper.inserted(live(agent), message as QueuedMessage))
    safely('could not order a continuation', () => keeper.continuation(live(agent), message as QueuedMessage))
  })
  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    safely('could not record a sent message', () => keeper.left(live(agent), message as QueuedMessage))
  })
  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    safely('could not record a removed message', () => keeper.left(live(agent), message as QueuedMessage))
  })

  ctx.inject(['commands'], (inner) => {
    inner.commands.register({
      name: 'queue',
      description: 'Messages a stop of DSH dropped from this conversation\'s queue: list, restore or forget them',
      input: { hint: '[restore|forget] [numbers]' },
      handler: async ({ agent, rawInput }) => runQueueCommand(keeper, live(agent), rawInput),
    })
  })
}
