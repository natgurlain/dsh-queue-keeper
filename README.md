<div align="center">

<img src="icon.svg" width="96" alt="">

# dsh-queue-keeper

**Messages you queued are still there after DSH restarts.**<br>
When DeepSeek Harness stops, the messages waiting in a conversation's queue are kept, and they go back into the queue when the conversation returns.

[![npm](https://img.shields.io/npm/v/%40natgurlain%2Fdsh-queue-keeper?label=npm)](https://www.npmjs.com/package/@natgurlain/dsh-queue-keeper)
[![CI](https://github.com/natgurlain/dsh-queue-keeper/actions/workflows/ci.yml/badge.svg)](https://github.com/natgurlain/dsh-queue-keeper/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![DSH](https://img.shields.io/badge/DSH-0.2.3--alpha.4-success)

[Quick start](#quick-start) · [What happens](#what-happens) · [/queue](#queue) · [How it tells a stop from you](#how-it-tells-a-stop-from-you) · [Configuration](#configuration) · [Limits](#limits)

</div>

---

```text
> /queue
Nothing is waiting to be put back.

1 message in the queue now; it is kept if DSH stops. Nothing is running: /queue restore starts the queue.
```

<sub>After a restart: the message typed while the agent was busy is back in the queue above the composer.</sub>

## Why

DSH 0.2.3 empties a conversation's queue whenever it disposes that conversation's agent: when the app quits, when `dsh web` restarts on a server, when a plugin reload restarts the agents. Messages you typed while the agent was busy are gone, with no notice. Their text is still in the session log, but nothing puts them back.

- **Nothing is lost.** The queue is written to disk at the moment DSH clears it, before it is cleared.
- **It comes back as it was.** When you open the conversation again, the messages are back in its queue, in their order, as DSH leaves a queue after you press Stop.
- **Never sent twice.** A message that is already queued again, or was sent, is not put back.
- **What you removed stays removed.** Deleting a queued message, editing it or sending it now is left alone.

## Quick start

In the DeepSeek Harness app, open **Plugins → Add plugin**, enter `@natgurlain/dsh-queue-keeper` and install. For `dsh web`:

```sh
dsh plugin --profile web add @natgurlain/dsh-queue-keeper
```

Restart DSH. There is nothing else to do.

<details>
<summary><b>Install from a checkout</b></summary>

You need Node.js 24.9+ and pnpm.

```sh
git clone https://github.com/natgurlain/dsh-queue-keeper.git && cd dsh-queue-keeper
pnpm install && pnpm run build
dsh plugin --profile web add -w "@natgurlain/dsh-queue-keeper@link:$PWD"
```

</details>

## What happens

1. While a turn runs, you type two more messages. They wait in the queue.
2. DSH stops: you quit the app, or the server restarts. The plugin writes the two messages to `~/.dsh/queue-keeper/<conversation>.json`, then DSH clears the queue as before.
3. DSH starts again and you open the conversation. The two messages are back in its queue. They run when the conversation runs next: after your next message is accepted they go first, in their old order, as a queue does after Stop. `/queue restore` starts them right away.
4. Once they are back in the queue they are DSH's queue again: a further stop keeps them the same way, and they are never put back twice.

With DSH's experimental **Session auto-resume** switched on, the turn the stop interrupted continues first and the messages run after it, as they would have without the stop. Keep `restore: queue` for that: with `run` the conversation is already busy with the kept messages when auto-resume looks at it, and auto-resume then leaves it alone.

Steering that had not reached the model yet (a message sent with **Send now** that the next step had not taken) is put back as an ordinary queued message, ahead of the others.

## /queue

| Command | |
|---|---|
| `/queue` | List messages waiting to be put back, and messages that the conversation's log shows a stop dropped before this plugin was installed |
| `/queue restore` | Put them all back and start the queue if nothing is running; also starts a queue left waiting after a restart or Stop |
| `/queue restore 1 3` | Only the listed numbers |
| `/queue forget`, `/queue forget 2` | Drop them without sending; they are no longer offered |

Messages found in the log are only listed. The plugin never sends them on its own, because a message you removed just before quitting leaves the same trace (see below).

## How it tells a stop from you

From DSH's own code (`@deepseek-ai/dsh-agent-loop` and `@deepseek-ai/dsh-api-session-controller` 0.2.3-alpha.4):

- Every queue change is logged as `agent/inbox/spliced`. A message that is sent is *claimed*: removed without an outcome, then logged as `user/message` with the same id.
- Every other removal is logged with `outcome: "canceled"`: removing a queued message in the app, editing it (the same id is inserted again), **Send now** (removed, then inserted into the steering queue), and the agent's `clear()`.
- `clear()` runs only from `agent.cancel(cause, { keepInbox: false })`. The Stop button and the other first-party callers keep the queue or give another cause (`user` for ACP and archiving, `parent` for subagents). The agent loop's teardown, `machine.cancel({ kind: 'disposed' }, { keepInbox: !ready })`, is the only call with cause `disposed` that clears the queue.

So the plugin wraps each conversation's `cancel`, and on exactly that call it keeps the messages you typed that are still queued. It also follows `agent/inbox/inserted`, `claimed` and `discarded` to keep a copy of each conversation's queue, so a removal you make is known to be yours.

The log alone cannot always tell. After a Stop the queue stays parked, and a quit then logs only the canceled splices, followed by the next start's `session/end-seed`; a message you removed just before quitting looks the same. The log is therefore used in two narrow cases only: for `/queue`'s list of older losses, which you choose from, and for a stop the plugin missed while it was still keeping a copy of that queue (for example when DSH stopped the plugin before the agents), where it restores a message only if the log shows it removed together with the whole queue and nothing else happened before DSH started again.

## Configuration

Set these in `cordis.patch.yml` or in the profile's plugin settings.

| Key | Default | |
|---|---|---|
| `restore` | `queue` | when a conversation returns: `queue` puts kept messages back in its queue, `run` also starts them if nothing is running, `off` leaves them for `/queue restore` |
| `keepDays` | `30` | forget kept messages of a conversation that has not returned after this many days |
| `dir` | `<DSH home>/queue-keeper` | where kept messages are stored; `DSH_HOME` is honoured |

The files hold what you typed and are readable only by you (mode 0600, folder 0700).

## Limits

- Only messages you typed are kept. Input that plugins, subagents or DSH itself queued is theirs to send again.
- A conversation comes back when DSH brings its agent back: when you open it in the app, send it a message or run a command in it. Until then its messages wait in the file.
- If DSH is killed outright (a crash, `kill -9`), it never clears the queue, and DSH's own log brings the messages back by itself. They are then parked in the queue as after Stop.
- Messages a stop dropped before the plugin was installed are not put back on their own; `/queue` lists them.
- Restored messages are the same messages, with the same id. Images and files sent with a queued message come back as the same references to DSH's stored attachments; that case is not covered by the tests.
- The plugin keeps a wrapper on each conversation's `cancel` until DSH ends, also after the plugin is turned off, so that a stop at quit time is still caught. A plugin reload replaces it rather than adding another.
- Conversations that DSH runs on another machine through [dsh-remote](https://github.com/natgurlain/dsh-remote) are kept by the plugin installed on that machine.

## Development

```sh
pnpm install
pnpm run typecheck
pnpm test            # vitest: recorded event sequences, and the plugin against a stand-in for DSH's inbox
pnpm run build
pnpm run smoke       # the built plugin in a real DSH: queue a message, stop DSH, start it, the message comes back and runs
```

Releases: bump `package.json`, push a `vX.Y.Z` tag, and the release workflow tests, attests and publishes to npm through trusted publishing.

## More DSH plugins

Part of a suite of 13 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugins by [@natgurlain](https://github.com/natgurlain):

- [dsh-browser-agent](https://github.com/natgurlain/dsh-browser-agent) — an AI agent for your real browser that asks before it acts
- [dsh-token-usage](https://github.com/natgurlain/dsh-token-usage) — where your tokens go, by day, model, project and session
- [dsh-prompt-improver](https://github.com/natgurlain/dsh-prompt-improver) — an Improve button that rewrites your draft using your project's real files
- [dsh-dreaming](https://github.com/natgurlain/dsh-dreaming) — reviews past sessions between conversations, consolidates them into versioned memory
- [dsh-code-checker](https://github.com/natgurlain/dsh-code-checker) — after each edit, the agent sees the type errors and missing imports it introduced
- [dsh-health-check](https://github.com/natgurlain/dsh-health-check) — one page showing what works and what doesn't
- [dsh-backup-model](https://github.com/natgurlain/dsh-backup-model) — a backup model that answers when your own can't be reached
- [dsh-approvals-relay](https://github.com/natgurlain/dsh-approvals-relay) — approval cards that reach you, with Mac and phone notifications
- [dsh-dev-ports](https://github.com/natgurlain/dsh-dev-ports) — agents take ports from your machine's registry and hand you friendly URLs
- [dsh-free-web-search](https://github.com/natgurlain/dsh-free-web-search) — free web search: Tavily, Brave, SearXNG, X via Grok, Wikipedia/Hacker News
- [dsh-self-context](https://github.com/natgurlain/dsh-self-context) — a working graph plus reversible fold/unfold of the agent's history
- [dsh-remote](https://github.com/natgurlain/dsh-remote) — work on SSH hosts from the desktop app

## License

[MIT](LICENSE) © 2026 Nat Gurlain
