#!/usr/bin/env node
import * as readline from 'node:readline'
import { ACP_CLIENT_VERSION } from '../../../version'
import { createSidecarRouter } from './router'
import { sendError, sendNotification } from './rpc-output'

// Redirect standard console.log/info/warn to stderr to keep stdout strictly for JSON-RPC
console.log = (...args) => console.error('[acp-engine:log]', ...args)
console.info = (...args) => console.error('[acp-engine:info]', ...args)
console.warn = (...args) => console.error('[acp-engine:warn]', ...args)

function startSidecar() {
  const router = createSidecarRouter()
  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false,
  })

  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const msg = JSON.parse(trimmed)
      if (msg.id !== undefined && msg.method) {
        await router.handle(msg.id, msg.method, msg.params)
      } else if (msg.method) {
        console.error('[acp-engine] received notification:', msg.method)
      }
    } catch (parseErr: any) {
      sendError(null, -32700, 'Parse error: ' + parseErr?.message)
    }
  })

  rl.on('close', async () => {
    console.error('[acp-engine] stdin closed, terminating sidecar...')
    await router.shutdown()
    process.exit(0)
  })

  sendNotification('ready', {
    version: ACP_CLIENT_VERSION,
    platform: process.platform,
    pid: process.pid,
  })
}

startSidecar()
