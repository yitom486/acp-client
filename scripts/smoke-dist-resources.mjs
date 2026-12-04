/**
 * 构建产物冒烟：从 dist 的 Core / Plugin / Internal 三级 ESM + CJS 入口验证导出边界与资源读取，
 * 并拉起随包 MCP 子进程入口完成 list→read。
 * 不碰源码、不启动 Agent、不访问网络；任一步失败即非零退出。
 * 运行前确保 `bun run build` 已执行。
 */
import { spawnSync, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import readline from 'node:readline'
import { fileURLToPath } from 'node:url'

const DIST = new URL('../dist/', import.meta.url)
const FIXTURE = new URL('../examples/fixtures/app-config/', import.meta.url)
const LICENSE_URL = new URL('../LICENSE', import.meta.url)

let failures = 0
function check(name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra}`)
  if (!cond) failures += 1
}

// 1. Core ESM & CJS 入口
const coreEsm = await import(new URL('index.js', DIST).href)
check('core esm AcpClient', typeof coreEsm.AcpClient === 'function')
check('core esm BUILTIN_ACP_RUNTIMES', coreEsm.BUILTIN_ACP_RUNTIMES?.some(({ id }) => id === 'claude-sdk'))
check('core esm local discovery', typeof coreEsm.discoverLocalRuntimes === 'function' && typeof coreEsm.selectPreferredRuntime === 'function')
check('core esm probeRuntimeQuota', typeof coreEsm.probeRuntimeQuota === 'function')
check('core esm ACP_CLIENT_VERSION', typeof coreEsm.ACP_CLIENT_VERSION === 'string' && coreEsm.ACP_CLIENT_VERSION.length > 0)
check('core esm hides internal driven adapters',
  coreEsm.acpReadTextFile === undefined &&
  coreEsm.AcpTerminalManager === undefined &&
  coreEsm.spawnAgentProcess === undefined)
const messagingEsm = await import(new URL('messaging.js', DIST).href)
check('optional messaging esm', typeof messagingEsm.AcpAgentMessenger === 'function' && coreEsm.AcpAgentMessenger === undefined)

const coreCjsProbe = spawnSync(process.execPath, ['-e', `
const sdk = require(${JSON.stringify(fileURLToPath(new URL('index.cjs', DIST)))});
const messaging = require(${JSON.stringify(fileURLToPath(new URL('messaging.cjs', DIST)))});
console.log(JSON.stringify({
  hasClient: typeof sdk.AcpClient === 'function',
  hasMessaging: typeof messaging.AcpAgentMessenger === 'function' && sdk.AcpAgentMessenger === undefined,
  hasClaudeSdk: sdk.BUILTIN_ACP_RUNTIMES?.some(({ id }) => id === 'claude-sdk'),
  hasDiscovery: typeof sdk.discoverLocalRuntimes === 'function' && typeof sdk.selectPreferredRuntime === 'function',
  hasQuotaProbe: typeof sdk.probeRuntimeQuota === 'function',
  hasVersion: typeof sdk.ACP_CLIENT_VERSION === 'string' && sdk.ACP_CLIENT_VERSION.length > 0,
  leaksInternal: sdk.acpReadTextFile !== undefined || sdk.AcpTerminalManager !== undefined || sdk.spawnAgentProcess !== undefined,
}));
`], { encoding: 'utf8' })
let coreCjs = null
try { coreCjs = JSON.parse((coreCjsProbe.stdout || '').trim().split('\n').pop()) } catch { /* ignore */ }
check('core cjs entry works without internal leaks',
  coreCjs?.hasClient === true && coreCjs?.hasClaudeSdk === true && coreCjs?.hasDiscovery === true && coreCjs?.hasMessaging === true &&
  coreCjs?.hasVersion === true && coreCjs?.leaksInternal === false,
  ` ${JSON.stringify(coreCjs)}`)

// 2. Plugin ESM & CJS 入口
const pluginEsm = await import(new URL('plugin.js', DIST).href)
const load = pluginEsm.readAppResourcesDir(fileURLToPath(FIXTURE))
check('plugin esm createRuntimeRegistry', typeof pluginEsm.createRuntimeRegistry === 'function')
check('plugin esm probeRuntimeQuota', typeof pluginEsm.probeRuntimeQuota === 'function')
check('plugin esm claudeSdk helpers', typeof pluginEsm.createClaudeSdkPlugin === 'function' && typeof pluginEsm.resolveClaudeCliExecutablePath === 'function')
check('plugin esm AcpClientEngine', typeof pluginEsm.AcpClientEngine === 'function')
check('plugin esm readAppResourcesDir', load.directoryReadable === true)
check('plugin esm skills found', JSON.stringify(load.skills.map((s) => s.name)) === '["demo-render"]')

const pluginCjsProbe = spawnSync(process.execPath, ['-e', `
const plugin = require(${JSON.stringify(fileURLToPath(new URL('plugin.cjs', DIST)))});
const load = plugin.readAppResourcesDir(${JSON.stringify(fileURLToPath(FIXTURE))});
console.log(JSON.stringify({
  hasRegistry: typeof plugin.createRuntimeRegistry === 'function',
  hasEngine: typeof plugin.AcpClientEngine === 'function',
  readable: load.directoryReadable,
  skills: load.skills.map((s) => s.name),
  digestLen: (plugin.digestAppResources(load) || '').length,
}));
`], { encoding: 'utf8' })
let pluginCjs = null
try { pluginCjs = JSON.parse((pluginCjsProbe.stdout || '').trim().split('\n').pop()) } catch { /* ignore */ }
check('plugin cjs entry works',
  pluginCjs?.hasRegistry === true && pluginCjs?.hasEngine === true && pluginCjs?.readable === true && pluginCjs?.digestLen === 64,
  ` ${JSON.stringify(pluginCjs)}`)

// 3. Internal ESM & CJS 入口
const internalEsm = await import(new URL('internal.js', DIST).href)
check('internal esm driven exports',
  typeof internalEsm.acpReadTextFile === 'function' &&
  typeof internalEsm.AcpTerminalManager === 'function' &&
  internalEsm.codexRuntimePlugin?.id === 'codex-acp')

const internalCjsProbe = spawnSync(process.execPath, ['-e', `
const internal = require(${JSON.stringify(fileURLToPath(new URL('internal.cjs', DIST)))});
console.log(JSON.stringify({
  hasFs: typeof internal.acpReadTextFile === 'function',
  hasTerm: typeof internal.AcpTerminalManager === 'function',
  hasCodex: internal.codexRuntimePlugin?.id === 'codex-acp',
}));
`], { encoding: 'utf8' })
let internalCjs = null
try { internalCjs = JSON.parse((internalCjsProbe.stdout || '').trim().split('\n').pop()) } catch { /* ignore */ }
check('internal cjs entry works',
  internalCjs?.hasFs === true && internalCjs?.hasTerm === true && internalCjs?.hasCodex === true,
  ` ${JSON.stringify(internalCjs)}`)

// 4. 随包 MCP 子进程入口（dist cjs + 真实 fixture）
const runner = new URL('app-skills-mcp-serve.cjs', DIST)
const child = spawn(process.execPath, [fileURLToPath(runner), fileURLToPath(FIXTURE)], {
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
})
let seq = 0
const pending = new Map()
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  try {
    const msg = JSON.parse(line)
    if (typeof msg.id === 'number' && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id) }
  } catch { /* ignore */ }
})
function rpc(method, params) {
  return new Promise((resolve) => {
    const id = ++seq
    const timer = setTimeout(() => { pending.delete(id); resolve({ error: { message: 'timeout' } }) }, 10000)
    pending.set(id, (msg) => { clearTimeout(timer); resolve(msg) })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
}
const tools = await rpc('tools/list', {})
const toolNames = (tools.result?.tools ?? []).map((t) => t.name)
check('dist mcp tools/list', JSON.stringify(toolNames) === '["app_list_skills","app_read_skill"]')
const read = await rpc('tools/call', { name: 'app_read_skill', arguments: { name: 'demo-render' } })
const doc = JSON.parse(read.result?.content?.[0]?.text ?? '{}')
const skillPath = join(fileURLToPath(FIXTURE), 'skills', 'demo-render', 'SKILL.md')
check('dist mcp read bytes', doc.text === readFileSync(skillPath, 'utf8'))
check('dist mcp read version', typeof doc.version === 'string' && doc.version.length === 16)
child.kill()

// 5. 包文件清单与 LICENSE
const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
check('package files allow dist & LICENSE', Array.isArray(pkg.files) && pkg.files.includes('dist') && pkg.files.includes('LICENSE'))
check('LICENSE file exists', existsSync(fileURLToPath(LICENSE_URL)))

if (failures > 0) {
  console.error(`SMOKE FAILED: ${failures} 项`)
  process.exitCode = 1
} else {
  console.log('SMOKE OK: dist Core/Plugin/Internal ESM/CJS & MCP 均可用')
}
