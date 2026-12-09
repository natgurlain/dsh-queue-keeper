// The built plugin in a real DSH: a message is queued while a turn runs, DSH
// is stopped (which disposes the agent and, without this plugin, drops the
// queue), DSH is started again, and the message must come back and run. A
// queued message the user removed must not. A local stand-in plays the model;
// DSH gets its own temporary home.
//
// DSH_SMOKE_CLI names the lib/bin.js of an installed @deepseek-ai/dsh, or a
// `dsh` launcher; without it, the version below is installed into the test's
// temporary folder.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const DSH_VERSION = '0.2.3-alpha.4'
assert.ok(existsSync(join(root, 'lib/index.js')), 'run `pnpm run build` first')

const directory = await realpath(await mkdtemp(join(tmpdir(), 'dsh-queue-keeper-smoke-')))
process.on('exit', () => rmSync(directory, { recursive: true, force: true }))
let cli = process.env.DSH_SMOKE_CLI
if (cli === undefined) {
  const folder = join(directory, 'dsh')
  await mkdir(folder)
  await writeFile(join(folder, 'package.json'), '{"private":true}')
  execFileSync('npm', ['install', '--no-fund', '--no-audit', `@deepseek-ai/dsh@${DSH_VERSION}`], { cwd: folder, stdio: 'inherit' })
  cli = join(folder, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
  console.log(`DSH ${JSON.parse(await readFile(join(dirname(cli), '../package.json'))).version}`)
}
const command = (args) => cli.endsWith('.js') ? [process.execPath, [cli, ...args]] : [cli, args]
const home = join(directory, 'home')
const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1' }
const token = randomUUID()

async function waitFor(check, label, host) {
  const deadline = Date.now() + 120_000
  while (Date.now() < deadline) {
    if (host !== undefined && host.child.exitCode !== null) throw new Error(`DSH ended while waiting for ${label}\n${host.log.slice(-5000)}`)
    const value = await check()
    if (value) return value
    await delay(100)
  }
  throw new Error(`timed out waiting for ${label}\n${host?.log.slice(-5000) ?? ''}`)
}

// The model: answers at once, except the first request for a prompt containing
// HOLD, which it keeps answering until DSH goes away. It notes the last user message of each request.
const textOf = message => typeof message?.content === 'string' ? message.content : (message?.content ?? []).map(part => part?.text ?? '').join('\n')
const asked = []
const held = new Set()
const model = createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString() || '{}')
  if (process.env.SMOKE_DEBUG) console.log('model request', JSON.stringify(body.messages?.map(m => [m.role, textOf(m).slice(0, 80)])), body.tools?.length)
  // DSH adds context as user messages of its own, in <system-reminder> tags.
  const last = textOf((body.messages ?? []).findLast(message => message.role === 'user' && !textOf(message).startsWith('<system-reminder>')))
  const base = { id: randomUUID(), object: 'chat.completion.chunk', created: 1, model: 'scripted' }
  const send = (delta, finish) => response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`)
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  if (body.tools === undefined || body.tools.length === 0) {
    // A title or other side request.
    send({ role: 'assistant', content: 'Title' }, 'stop')
    return response.end('data: [DONE]\n\n')
  }
  asked.push(last)
  if (last.includes('HOLD') && !held.has(last)) {
    held.add(last)
    send({ role: 'assistant', content: 'Working' }, null)
    const timer = setInterval(() => send({ content: '.' }, null), 500)
    response.on('close', () => clearInterval(timer))
    return
  }
  send({ role: 'assistant', content: `Done: ${last}` }, null)
  send({}, 'stop')
  response.end('data: [DONE]\n\n')
})
model.listen(0, '127.0.0.1')
await once(model, 'listening')

const patch = join(directory, 'smoke.patch.yml')
await writeFile(patch, [
  '- id: agent-default-model', '  config:', '    provider: scripted', '    model: scripted',
  '- id: llm-pi-ai', '  config:', '    providers:', '      scripted:', '        api: openai-completions',
  `        baseURL: http://127.0.0.1:${model.address().port}/v1`, '        headers:', '          Authorization: Bearer local',
  '        models:', '          - id: scripted', '        retryPolicy:', '          mode: normal', '          maxRetries: 0',
  '- insert:',
  '    - id: queue-keeper-smoke-probe', `      name: ${JSON.stringify(pathToFileURL(join(root, 'scripts/fixtures/probe.mjs')).href)}`,
  '      config:', `        token: ${JSON.stringify(token)}`, '',
].join('\n'))
// DSH's optional session auto-resume, which continues a turn a stop interrupted.
const resumePatch = join(directory, 'auto-resume.patch.yml')
await writeFile(resumePatch, [
  '- insert:', '    - id: session-auto-resume', "      name: '@deepseek-ai/dsh-session-auto-resume'", '      config:', '        settleMs: 500', '',
].join('\n'))

async function startDsh(...extra) {
  const [file, args] = command(['web', '--patch', patch, ...extra.flatMap(path => ['--patch', path]), '--no-open', '--host', '127.0.0.1', '--port', '0'])
  const child = spawn(file, args, { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] })
  const host = { child, log: '' }
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { host.log += data })
  const probe = await waitFor(() => [...host.log.matchAll(/Smoke probe: (http:\S+)/gu)].at(-1)?.[1], 'DSH to start', host)
  await waitFor(() => /dsh web: http:/u.test(host.log), 'DSH to be ready', host)
  const rpc = async (namespace, method, args) => {
    const response = await fetch(probe, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ namespace, method, args }) })
    const text = await response.text()
    assert.ok(response.ok, `${namespace}.${method}: ${text}\n${host.log.slice(-3000)}`)
    return JSON.parse(text)
  }
  return {
    ...host,
    rpc,
    prompt: (sessionId, text) => rpc('session', 'prompt', { request: { requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text }] } }),
    state: sessionId => rpc('session', 'state', { request: { sessionId } }),
    queue: async sessionId => ((await rpc('session', 'state', { request: { sessionId } })).queue ?? []).map(item => ({ id: item.id ?? item.itemId, text: textOf(item) || JSON.stringify(item) })),
    async stop() {
      const exit = once(child, 'exit')
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000)
      if (child.exitCode === null) await exit
      clearTimeout(timer)
    },
  }
}

const storeOf = sessionId => {
  try { return JSON.parse(readFileSync(join(home, 'queue-keeper', `${sessionId}.json`), 'utf8')) } catch { return undefined }
}

let dsh
try {
  const [file, args] = command(['plugin', '--profile', 'web', 'add', '-w', `@natgurlain/dsh-queue-keeper@link:${root.replace(/\/$/u, '')}`])
  try {
    execFileSync(file, args, { env, cwd: directory, stdio: 'pipe' })
  } catch (error) {
    throw new Error(`dsh plugin add failed:\n${error.stdout}\n${error.stderr}`)
  }
  const work = join(directory, 'work')
  await mkdir(work)

  dsh = await startDsh()
  const created = await dsh.rpc('session', 'create', { request: { cwd: work } })
  const sessionId = typeof created === 'string' ? created : created.sessionId
  await dsh.prompt(sessionId, 'HOLD: a long task')
  await waitFor(() => asked.includes('HOLD: a long task'), 'the long turn to start', dsh)
  await dsh.prompt(sessionId, 'Then run the tests.')
  await dsh.prompt(sessionId, 'Never mind this one.')
  const queued = await waitFor(async () => { const queue = await dsh.queue(sessionId); return queue.length === 2 && queue }, 'two queued messages', dsh)
  console.log('--- queued while the turn runs:', queued.map(item => item.text))
  await dsh.rpc('session', 'updateQueue', { request: { sessionId, itemId: queued[1].id, action: { kind: 'remove' } } })
  await waitFor(async () => (await dsh.queue(sessionId)).length === 1, 'the removal', dsh)
  assert.deepEqual(storeOf(sessionId)?.pending.map(entry => textOf(entry.message)), ['Then run the tests.'])

  await dsh.stop()
  const kept = storeOf(sessionId)
  console.log('--- kept when DSH stopped:', kept?.kept.map(entry => textOf(entry.message)))
  assert.deepEqual(kept?.kept.map(entry => textOf(entry.message)), ['Then run the tests.'], 'the queue was not kept')

  dsh = await startDsh()
  // Opening the conversation, as the app does, brings its agent back.
  const back = await waitFor(async () => {
    await dsh.rpc('commands', 'execute', { agentId: sessionId, line: '/queue', submittedAttachments: [] })
    const queue = await dsh.queue(sessionId)
    return queue.length > 0 && queue
  }, 'the queue to come back', dsh)
  console.log('--- back in the queue after the restart:', back.map(item => item.text))
  assert.deepEqual(back.map(item => item.text), ['Then run the tests.'])
  assert.equal(storeOf(sessionId)?.kept.length ?? 0, 0)

  // The next message the user sends runs after it.
  const before = asked.length
  await dsh.prompt(sessionId, 'And a new message.')
  await waitFor(async () => asked.length >= before + 2 && !(await dsh.state(sessionId)).running, 'both to run', dsh)
  console.log('--- the model was asked, in order:', asked.slice(before))
  assert.deepEqual(asked.slice(before), ['Then run the tests.', 'And a new message.'])
  assert.equal(asked.includes('Never mind this one.'), false, 'a removed message was sent')
  assert.deepEqual(await dsh.queue(sessionId), [])

  // Once more: nothing is put back twice.
  await dsh.stop()
  dsh = await startDsh()
  await dsh.rpc('commands', 'execute', { agentId: sessionId, line: '/queue', submittedAttachments: [] })
  await delay(1_000)
  assert.deepEqual(await dsh.queue(sessionId), [])
  await dsh.stop()

  // With session auto-resume, the interrupted turn continues first and the kept message runs after it.
  dsh = await startDsh(resumePatch)
  const second = await dsh.rpc('session', 'create', { request: { cwd: work } })
  const secondId = typeof second === 'string' ? second : second.sessionId
  await dsh.prompt(secondId, 'HOLD: another long task')
  await waitFor(() => asked.includes('HOLD: another long task'), 'the second long turn to start', dsh)
  await dsh.prompt(secondId, 'After the continuation.')
  await waitFor(async () => (await dsh.queue(secondId)).length === 1, 'the second queued message', dsh)
  await delay(1_000)
  await dsh.stop()
  const resumedFrom = asked.length
  dsh = await startDsh(resumePatch)
  await waitFor(async () => asked.length >= resumedFrom + 2 && !(await dsh.state(secondId)).running, 'the continuation and the kept message', dsh)
  console.log('--- with auto-resume, the model was asked:', asked.slice(resumedFrom))
  assert.equal(asked.slice(resumedFrom).length, 2)
  assert.equal(asked.at(-1), 'After the continuation.')
  console.log('Smoke passed.')
} finally {
  await dsh?.stop()
  model.closeAllConnections()
  model.close()
}
