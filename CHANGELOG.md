# Changelog

## v0.1.0

First release.

- **Queued messages survive a stop of DSH.** When DSH disposes a conversation's agent (the app quits, `dsh web` restarts, a plugin reload), the messages you typed that were still waiting are written to `<DSH home>/queue-keeper` before DSH clears the queue, and they go back into the queue when the conversation returns.
- **Only a stop counts.** Removing, editing or sending a queued message is left alone; the plugin acts only on DSH's `cancel({ kind: 'disposed' })` without `keepInbox`, the one call that clears a queue at a stop.
- **Never sent twice.** Messages already queued again or sent are not put back.
- **`/queue`** lists messages waiting to be put back and messages an earlier stop dropped (found in the conversation's log); `/queue restore` puts them back and starts the queue; `/queue forget` drops them.
- **Session auto-resume** continues the interrupted turn first; kept messages run after it.
- Settings: `restore` (`queue`, `run`, `off`), `keepDays`, `dir`.
