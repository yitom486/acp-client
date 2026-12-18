import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const workspaceRoot = await mkdtemp(join(tmpdir(), 'acp-permissions-smoke-'))
const fixture = join(workspaceRoot, 'agent.cjs')
const readOnlyFile = join(workspaceRoot, 'read-only.txt')
await writeFile(readOnlyFile, 'fixture content')
await writeFile(fixture, String.raw`
  const { createInterface } = require('node:readline');
  const name = process.argv[2];
  const send = (fields) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n');
  const pending = new Map();
  const hostRequests = new Map();
  let receivedCancel = false;
  let sessionPresent = false;
  let rejectNextDelete = true;
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params, result, error } = JSON.parse(line);
    if (!method && hostRequests.has(id)) {
      const receive = hostRequests.get(id);
      hostRequests.delete(id);
      receive({ result, error });
    } else if (!method && pending.has(id)) {
      const promptId = pending.get(id);
      pending.delete(id);
      send({ id: promptId, result: {
        stopReason: result?.outcome?.outcome === 'cancelled' ? 'cancelled' : 'end_turn',
        _meta: { permission: result?.outcome, receivedCancel,
          usage: { inputTokens: 20, outputTokens: 5, cachedReadTokens: 15 } },
      } });
    } else if (method === 'initialize') {
      send({ id, result: { protocolVersion: 1, authMethods: [],
        agentInfo: { name, version: '1' },
        agentCapabilities: { sessionCapabilities: name === 'limited' ? {} : { close: {}, list: {}, delete: {}, resume: {} } },
        _meta: { clientCapabilities: params.clientCapabilities },
      } });
    } else if (method === 'session/new') {
      sessionPresent = true;
      send({ id, result: { sessionId: 'fixture-session' } });
    } else if (method === 'session/resume') {
      if (sessionPresent && params.sessionId === 'fixture-session') send({ id, result: {} });
      else send({ id, error: { code: -32602, message: 'Unknown session' } });
    } else if (method === 'session/list') {
      send({ id, result: {
        sessions: sessionPresent && !params.cursor ? [{ sessionId: 'fixture-session', cwd: process.cwd() }] : [],
        nextCursor: params.cursor ? null : 'page-2',
      } });
    } else if (method === 'session/delete') {
      if (rejectNextDelete) {
        rejectNextDelete = false;
        send({ id, error: { code: -32000, message: 'Delete rejected' } });
      } else {
        sessionPresent = false;
        send({ id, result: {} });
      }
    } else if (method === 'session/close') {
      setTimeout(() => send({ id, result: {} }), 75);
    } else if (method === 'fixture/no_params') {
      send({ id, result: { omitted: params === undefined } });
    } else if (method === 'fixture/terminal') {
      const requestId = 'terminal-' + id;
      hostRequests.set(requestId, response => send({ id, result: response }));
      const payload = params.terminalId ? { terminalId: params.terminalId } : { command: process.execPath, args: ['-e', '0'] };
      send({ id: requestId, method: params.terminalId ? 'terminal/output' : 'terminal/create',
        params: { ...payload, sessionId: 'fixture-session' } });
    } else if (method === 'fixture/host_capabilities') {
      const requests = [
        ['fs/read_text_file', { path: params.path }],
        ['fs/write_text_file', { path: params.path, content: 'should be denied' }],
        ['terminal/create', { command: process.execPath, args: ['-e', '0'] }],
      ];
      Promise.all(requests.map(([method, payload], index) => new Promise(resolve => {
        const requestId = 'host-' + id + '-' + index;
        hostRequests.set(requestId, resolve);
        send({ id: requestId, method, params: { ...payload, sessionId: 'fixture-session' } });
      }))).then(responses => send({ id, result: responses }));
    } else if (method === 'session/prompt') {
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture delta' },
      } } });
      send({ method: 'session/update', params: { sessionId: params.sessionId, update: {
        sessionUpdate: 'usage_update', used: 500, size: 32768,
      } } });
      receivedCancel = false;
      const permissionId = 'permission-' + id;
      pending.set(permissionId, id);
      send({ id: permissionId, method: 'session/request_permission', params: {
        sessionId: params.sessionId,
        toolCall: { toolCallId: 'tool-' + id, name: 'fixture', rawInput: { command: params.prompt[0].text }, title: 'Execute fixture command', kind: 'execute' },
        options: [
          { optionId: 'allow', name: 'Allow once', kind: 'allow_once',
            ...(params.prompt[0].text === 'warning' ? { _meta: { 'agy.security.warning': { title: 'Needs review' } } } : {}) },
          { optionId: 'deny', name: 'Deny once', kind: 'reject_once' },
        ],
      } });
    } else if (method === 'session/cancel') {
      if (id !== undefined) throw new Error('session/cancel must be a notification');
      receivedCancel = true;
    }
  });
`)

const sidecar = spawn(process.execPath, [fileURLToPath(new URL('../dist/sidecar.cjs', import.meta.url))], {
  cwd: workspaceRoot, stdio: ['pipe', 'pipe', 'inherit'],
})
const closed = once(sidecar, 'close')
const stream = createInterface({ input: sidecar.stdout })
const messages = []
let pendingMessage
let id = 0
stream.on('line', (line) => {
  const message = JSON.parse(line)
  if (pendingMessage?.predicate(message)) pendingMessage.finish(message)
  else messages.push(message)
})

function receive(predicate) {
  const index = messages.findIndex(predicate)
  if (index !== -1) return Promise.resolve(messages.splice(index, 1)[0])
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingMessage = undefined
      reject(new Error('Timed out waiting for sidecar response'))
    }, 5000)
    pendingMessage = { predicate, finish: (message) => {
      clearTimeout(timer)
      pendingMessage = undefined
      resolve(message)
    } }
  })
}

function send(method, params) {
  const requestId = ++id
  sidecar.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n')
  return requestId
}

const reply = (requestId) => receive((message) => message.id === requestId)
const rpc = (method, params) => reply(send(method, params))
const connectOptions = (name) => ({
  runtime: 'antigravity-cli', workspaceRoot, dataDir: workspaceRoot,
  customCommand: process.execPath, customArgs: [fixture, name],
  hostCapabilities: { readTextFile: true, writeTextFile: false, terminal: false },
})
const permission = async () => (await receive((message) => message.method === 'permission/request')).params
const choose = (requestId, optionId) => rpc('permission/respond', {
  requestId, outcome: { outcome: 'selected', optionId },
})

try {
  const connected = await rpc('client/connect', connectOptions('fixture'))
  assert.equal(connected.result.initResponse.agentInfo.name, 'fixture')
  const advertised = connected.result.initResponse._meta.clientCapabilities
  assert.deepEqual(advertised.fs, { readTextFile: true, writeTextFile: false })
  assert.equal(advertised.terminal, false)

  const strict = await rpc('session/open', { resumeSessionId: 'fixture-session', restorePolicy: 'restore-only' })
  assert.equal(strict.error.data.code, 'ACP_SESSION_RESTORE_FAILED')
  assert.equal(strict.error.data.nextAction, 'open_new_session')
  assert.deepEqual(strict.error.data.restoreAttempts.map(({ method, ok }) => ({ method, ok })), [{ method: 'resume', ok: false }])
  assert.deepEqual((await rpc('session/list', {})).result.sessions, [])

  const { sessionId, openReport } = (await rpc('session/open', {
    resumeSessionId: 'fixture-session', mcpServers: [{ name: 'fixture-mcp', command: 'fixture', args: [], env: [] }],
  })).result
  assert.equal(openReport.restoreMethod, 'new')
  assert.equal(openReport.sessionRestored, false)
  assert.equal(openReport.mcpStatus, 'accepted')

  const listed = (await rpc('session/list', { cwd: workspaceRoot })).result
  assert.equal(listed.sessions[0].sessionId, sessionId)
  assert.equal(listed.nextCursor, 'page-2')
  assert.equal(listed.cursor, listed.nextCursor)
  assert.equal(listed.verified, true)
  assert.deepEqual((await rpc('session/list', { cursor: listed.nextCursor })).result.sessions, [])

  const probe = await rpc('agent/request', { method: 'fixture/host_capabilities', params: { path: readOnlyFile } })
  assert.equal(probe.result.result[0].result.content, 'fixture content')
  assert.equal(probe.result.result[1].error.code, -32601)
  assert.equal(probe.result.result[2].error.code, -32601)
  const deniedDelete = await rpc('session/delete', { sessionId })
  assert.equal(deniedDelete.error.data.stage, 'delete_session')
  assert.equal((await rpc('session/list', {})).result.sessions[0].sessionId, sessionId)

  const startPrompt = () => send('session/prompt', { sessionId, promptText: 'Run the fixture tool' })

  for (const optionId of ['deny', 'allow']) {
    const promptId = startPrompt()
    const request = await permission()
    assert.equal(request.sessionId, sessionId)
    assert.deepEqual(request.options.map((option) => option.kind), ['allow_once', 'reject_once'])
    assert.equal((await choose(request.requestId, 'unknown')).error.code, -32602)
    assert.equal((await choose(request.requestId, optionId)).result.success, true)
    assert.deepEqual((await reply(promptId)).result.result._meta.permission, { outcome: 'selected', optionId })
  }
  const nextEvent = (type) => receive(message => message.method === 'session/event' && message.params.type === type)
  assert.equal((await nextEvent('message_delta')).params.text, 'fixture delta')
  const usageUpdate = (await nextEvent('context_usage')).params
  assert.equal(usageUpdate.sessionId, sessionId)
  assert.equal(usageUpdate.usedTokens, 500)
  assert.equal(usageUpdate.maxTokens, 32768)
  const promptUsage = (await nextEvent('context_usage')).params
  assert.equal(promptUsage.sessionId, sessionId)
  assert.equal(promptUsage.inputTokens, 20)
  assert.equal(promptUsage.cachedReadTokens, 15)
  assert.equal((await nextEvent('prompt_finished')).params.stopReason, 'end_turn')

  const promptId = startPrompt()
  const request = await permission()
  assert.equal((await rpc('session/cancel', { sessionId })).result.success, true)
  const withdrawal = await receive((message) => message.method === 'permission/cancelled')
  assert.equal(withdrawal.params.requestId, request.requestId)
  assert.equal(withdrawal.params.reason, 'session_cancelled')
  const cancelled = (await reply(promptId)).result.result
  assert.equal(cancelled.stopReason, 'cancelled')
  assert.equal(cancelled._meta.receivedCancel, true)
  assert.equal((await receive(message => message.method === 'session/event' &&
    message.params.type === 'prompt_finished' && message.params.stopReason === 'cancelled')).params.sessionId, sessionId)
  assert.equal((await choose(request.requestId, 'allow')).error.code, -32007)

  const setPolicy = permissionMode => rpc('session/set_permission_mode', { sessionId, permissionMode })
  assert.equal((await setPolicy('bogus')).error.code, -32602)
  assert.equal((await setPolicy('session')).result.success, true)
  const first = startPrompt()
  const manual = await permission()
  assert.equal((await choose(manual.requestId, 'allow')).result.success, true)
  assert.equal((await reply(first)).result.result._meta.permission.optionId, 'allow')
  assert.equal((await reply(startPrompt())).result.result._meta.permission.optionId, 'allow')
  const different = send('session/prompt', { sessionId, promptText: 'Different command' })
  assert.equal((await choose((await permission()).requestId, 'deny')).result.success, true)
  assert.equal((await reply(different)).result.result._meta.permission.optionId, 'deny')
  assert.equal((await setPolicy('auto')).result.success, true)
  const automatic = await rpc('session/prompt', { sessionId, promptText: 'One more command' })
  assert.equal(automatic.result.result._meta.permission.optionId, 'allow')
  const warned = send('session/prompt', { sessionId, promptText: 'warning' })
  const warning = await permission()
  assert.equal(warning.securityWarning.title, 'Needs review')
  assert.equal((await choose(warning.requestId, 'deny')).result.success, true)
  assert.equal((await reply(warned)).result.result._meta.permission.optionId, 'deny')
  assert.equal((await setPolicy('manual')).result.success, true)

  // Returning to session mode must not revive grants from a previous policy.
  assert.equal((await setPolicy('session')).result.success, true)
  for (let i = 0; i < 2; i++) {
    const repeated = startPrompt()
    assert.equal((await choose((await permission()).requestId, 'deny')).result.success, true)
    assert.equal((await reply(repeated)).result.result._meta.permission.optionId, 'deny')
  }

  const pendingPrompt = startPrompt()
  const pending = await permission()
  const earlier = send('client/connect', connectOptions('earlier'))
  const laterOptions = connectOptions('later')
  laterOptions.hostCapabilities.terminal = true
  const later = send('client/connect', laterOptions)
  const replaced = await receive((message) => message.method === 'permission/cancelled')
  assert.equal(replaced.params.requestId, pending.requestId)
  assert.equal(replaced.params.reason, 'connection_closed')
  await reply(pendingPrompt)
  assert.equal((await reply(earlier)).error.code, -32800)
  assert.equal((await reply(later)).result.initResponse.agentInfo.name, 'later')
  assert.equal((await choose(pending.requestId, 'allow')).error.code, -32007)

  assert.equal((await rpc('session/open', { permissionMode: true })).error.code, -32602)
  const laterSession = (await rpc('session/open', { permissionMode: 'auto' })).result.sessionId
  const unattended = await rpc('session/prompt', { sessionId: laterSession, promptText: 'Unattended' })
  assert.equal(unattended.result.result._meta.permission.optionId, 'allow')
  const terminal = (await rpc('agent/request', { method: 'fixture/terminal' })).result.result.result
  assert.equal(typeof terminal.terminalId, 'string')
  assert.equal((await rpc('agent/request', { method: 'fixture/no_params' })).result.result.omitted, false)
  assert.equal((await rpc('agent/request', { method: 'fixture/no_params', omitParams: true })).result.result.omitted, true)
  assert.equal((await rpc('agent/request', { method: 'fixture/no_params', params: {}, omitParams: true })).error.code, -32602)
  assert.equal((await rpc('session/close', { sessionId: laterSession })).result.success, true)
  const output = await rpc('agent/request', { method: 'fixture/terminal', params: { terminalId: terminal.terminalId } })
  assert.equal(output.result.result.error.code, -32000)
  assert.equal((await rpc('session/prompt', { sessionId: laterSession, promptText: 'closed' })).error.code, -32004)
  const restored = (await rpc('session/open', { resumeSessionId: laterSession, restorePolicy: 'restore-only' })).result
  assert.equal(restored.openReport.sessionRestored, true)
  assert.equal(restored.openReport.restoreMethod, 'resume')
  // Same native ID, fresh policy after close and resume.
  const resumedPrompt = send('session/prompt', { sessionId: laterSession, promptText: 'Unattended' })
  assert.equal((await choose((await permission()).requestId, 'deny')).result.success, true)
  assert.equal((await reply(resumedPrompt)).result.result._meta.permission.optionId, 'deny')
  assert.equal((await rpc('session/delete', { sessionId: laterSession })).error.data.stage, 'delete_session')
  assert.equal((await rpc('session/delete', { sessionId: laterSession })).result.success, true)
  assert.deepEqual((await rpc('session/list', {})).result.sessions, [])
  assert.equal((await rpc('session/prompt', { sessionId: laterSession, promptText: 'deleted' })).error.code, -32004)

  await rpc('client/connect', connectOptions('limited'))
  for (const method of ['session/list', 'session/close', 'session/delete']) {
    assert.equal((await rpc(method, { sessionId })).error.data.code, 'ACP_UNSUPPORTED')
  }

  console.log('SMOKE OK: sidecar sessions, recovery, events, host capabilities and approvals')
} finally {
  sidecar.stdin.end()
  const deadline = setTimeout(() => sidecar.kill(), 3000)
  await closed
  clearTimeout(deadline)
  stream.close()
  await rm(workspaceRoot, { recursive: true, force: true })
}
