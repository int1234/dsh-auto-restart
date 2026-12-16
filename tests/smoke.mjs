/**
 * dsh-auto-restart 冒烟测试（不依赖真实 DSH，也不真的重启）。
 * 运行：node tests/smoke.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auto-restart-test-'))
process.env.DSH_HOME = path.join(tmp, 'dsh-home')

const { apply, resolveConfig } = await import(pathToFileURL(path.join(root, 'lib', 'index.js')).href)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function fakeCtx() {
  const tools = new Map()
  const listeners = []
  const cleanups = []
  const flushed = []
  const prompts = []
  return {
    tools,
    listeners,
    cleanups,
    flushed,
    prompts,
    ctx: {
      tools: {
        register(definition) {
          tools.set(definition.name, definition)
          return () => tools.delete(definition.name)
        },
      },
      sessions: {
        get(id) {
          return { id, fakeSession: true }
        },
        async flush(session) {
          flushed.push(session.id)
          return true
        },
      },
      sessionController: {
        async prompt(request) {
          prompts.push(request)
          return { accepted: true }
        },
        async state() {
          return { running: true }
        },
      },
      on(event, listener) {
        if (event === 'session/event') listeners.push(listener)
        return () => {}
      },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
        return () => {}
      },
    },
    emitTurnEnd(sessionId) {
      for (const listener of listeners) {
        listener({ id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      }
    },
    dispose() {
      for (const cleanup of cleanups) cleanup()
    },
  }
}

function baseConfig(name) {
  const dir = path.join(tmp, name)
  return {
    stateFile: path.join(dir, 'state.json'),
    logFile: path.join(dir, 'restart.log'),
    exePath: 'C:\\Fake\\DeepSeek Harness.exe',
    helperScript: path.join(root, 'scripts', 'restart.cmd'),
    settleMs: 5,
    resumeDelayMs: 5,
    resumeMaxAgeMs: 60000,
    delaySeconds: 2,
    taskName: 'DshRestart',
  }
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
}

// 1. 工具登记 -> turn/end -> 刷盘 -> spawn helper
{
  const config = resolveConfig(baseConfig('flow'))
  const fake = fakeCtx()
  const spawns = []
  apply(fake.ctx, config, {
    async spawnHelper(cfg, options) {
      spawns.push({ cfg, options })
      return { pid: 4321 }
    },
  })
  assert.ok(fake.tools.has('dsh_restart'), 'dsh_restart tool should be registered')
  const tool = fake.tools.get('dsh_restart')
  assert.equal(tool.parameters.properties.reason.type, 'string')
  assert.equal(tool.parameters.properties.continueAfterRestart.type, 'boolean')
  assert.ok(tool.parameters.required.includes('continueAfterRestart'))
  await assert.rejects(
    () => tool.execute({ reason: '缺少是否继续的选择' }, { agent: { id: 'session-Z' } }),
    /continueAfterRestart/,
  )

  const result = await tool.execute(
    { reason: '加载新插件后验证工具是否出现', continueAfterRestart: true },
    { agent: { id: 'session-A' } },
  )
  assert.match(result.text, /结束本轮/)
  let state = readJson(config.stateFile)
  assert.equal(state.phase, 'collecting')
  assert.equal(state.requests.length, 1)
  assert.equal(state.requests[0].sessionId, 'session-A')
  assert.equal(state.requests[0].continueAfterRestart, true)
  assert.equal(state.requests[0].ready, false)
  assert.equal(spawns.length, 0)

  fake.emitTurnEnd('session-A')
  await sleep(120)
  assert.equal(fake.flushed.length, 1)
  assert.equal(fake.flushed[0], 'session-A')
  assert.equal(spawns.length, 1)
  assert.equal(spawns[0].options.dryRun, false)
  state = readJson(config.stateFile)
  assert.equal(state.phase, 'launching')
  assert.equal(state.hostPid, process.pid)
  assert.equal(state.helperPid, 4321)
  assert.equal(state.requests[0].ready, true)
  fake.dispose()

  // 2. 模拟新进程启动：旧 hostPid -> 自动续接并清理状态
  state.hostPid = 987654321
  writeJson(config.stateFile, state)
  const next = fakeCtx()
  apply(next.ctx, config, {
    async spawnHelper() {
      throw new Error('new process must not spawn a second helper')
    },
  })
  await sleep(120)
  assert.equal(next.prompts.length, 1)
  assert.equal(next.prompts[0].sessionId, 'session-A')
  assert.match(next.prompts[0].content[0].text, /DSH 自动重启完成/)
  assert.match(next.prompts[0].content[0].text, /加载新插件后验证工具是否出现/)
  assert.ok(next.prompts[0].requestId)
  assert.equal(fs.existsSync(config.stateFile), false, 'state file should be cleared after resume')
  next.dispose()
}

// 3. 多个会话一起登记：要等所有调用方这一轮都结束才重启
{
  const config = resolveConfig(baseConfig('multi'))
  const fake = fakeCtx()
  let spawns = 0
  apply(fake.ctx, config, {
    async spawnHelper() {
      spawns += 1
      return { pid: 5555 }
    },
  })
  const tool = fake.tools.get('dsh_restart')
  await tool.execute({ reason: 'A task', continueAfterRestart: true }, { agent: { id: 'session-A' } })
  await tool.execute({ reason: 'B task', continueAfterRestart: false }, { agent: { id: 'session-B' } })

  fake.emitTurnEnd('session-A')
  await sleep(80)
  assert.equal(spawns, 0, 'must wait for session B')
  let state = readJson(config.stateFile)
  assert.equal(state.requests.find((r) => r.sessionId === 'session-A').ready, true)
  assert.equal(state.requests.find((r) => r.sessionId === 'session-B').ready, false)

  fake.emitTurnEnd('session-B')
  await sleep(120)
  assert.equal(spawns, 1)
  assert.deepEqual(fake.flushed.sort(), ['session-A', 'session-B'])
  state = readJson(config.stateFile)
  assert.equal(state.requests.every((r) => r.ready), true)
  fake.dispose()

  // 模拟重启后的新进程：只有选 true 的会话收到续接命令，选 false 的静默跳过。
  state.hostPid = 987654321
  writeJson(config.stateFile, state)
  const next = fakeCtx()
  apply(next.ctx, config, { spawnHelper: async () => ({ pid: 1 }) })
  await sleep(120)
  assert.equal(next.prompts.length, 1)
  assert.equal(next.prompts[0].sessionId, 'session-A')
  assert.match(next.prompts[0].content[0].text, /A task/)
  assert.equal(fs.existsSync(config.stateFile), false)
  next.dispose()
}

// 4. 上一进程遗留的 collecting 状态不会触发续接，只清理
{
  const config = resolveConfig(baseConfig('stale'))
  writeJson(config.stateFile, {
    version: 1,
    phase: 'collecting',
    hostPid: 123456789,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    requests: [{ sessionId: 'session-old', reason: 'old', requestedAt: Date.now(), ready: false }],
  })
  const fake = fakeCtx()
  apply(fake.ctx, config, { spawnHelper: async () => ({ pid: 1 }) })
  await sleep(60)
  assert.equal(fs.existsSync(config.stateFile), false)
  assert.equal(fake.prompts.length, 0)
  fake.dispose()
}

// 5. 续接消息带固定 requestId，重复启动不会插入重复消息（模拟重启后插件重载）
{
  const config = resolveConfig(baseConfig('dedupe'))
  const state = {
    version: 1,
    phase: 'launching',
    hostPid: 111111,
    launchedAt: Date.now(),
    updatedAt: Date.now(),
    requests: [{ sessionId: 'session-X', reason: 'dedupe test', continueAfterRestart: true, requestedAt: Date.now(), ready: true }],
  }
  writeJson(config.stateFile, state)

  // 第一次启动：resumeDelayMs 之前就模拟崩溃，状态停在 resuming 且已有 requestId。
  const first = fakeCtx()
  apply(first.ctx, { ...config, resumeDelayMs: 120 }, { spawnHelper: async () => ({ pid: 1 }) })
  await sleep(20)
  let resuming = readJson(config.stateFile)
  assert.equal(resuming.phase, 'resuming')
  const requestId = resuming.requests[0].resumeRequestId
  assert.ok(requestId)
  first.dispose()

  // 第二个“进程”重试续接，应沿用同一个 requestId。
  const second = fakeCtx()
  apply(second.ctx, { ...config, resumeDelayMs: 5 }, { spawnHelper: async () => ({ pid: 1 }) })
  await sleep(100)
  assert.equal(second.prompts.length, 1)
  assert.equal(second.prompts[0].requestId, requestId)
  assert.equal(fs.existsSync(config.stateFile), false)
  second.dispose()
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log('dsh-auto-restart smoke tests passed')
