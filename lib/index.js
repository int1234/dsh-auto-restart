/**
 * dsh-auto-restart —— 给会话一个不会打断自己的 DSH 重启工具。
 *
 * 流程：
 *   1. 会话调用 dsh_restart，只登记一条请求，不立刻杀进程；
 *   2. 等发起会话这一轮正常结束（turn/end）、会话日志刷盘后，把状态写成 launching，
 *      通过 WMI 启动脱离 DSH Job Object 的 restart.cmd；
 *   3. restart.cmd 杀掉旧进程并用计划任务 DshRestart 重新拉起桌面端；
 *   4. 新进程加载插件时读到 launching 状态，等启动稳定后给每个发起会话发一条续接消息。
 *
 * 边界：
 *   - 只保证调用方会话不被中途打断；重启那一刻其他正在跑的会话仍可能被打断。
 *   - 只支持 Windows 桌面版（依赖 WMI 和 DshRestart 计划任务；任务不可用时脚本会直接拉起 exe）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-auto-restart'
export const inject = ['tools', 'sessions', 'sessionController']

const PLUGIN_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const STATE_VERSION = 1
const MAX_REASON_CHARS = 1000
const RESUME_MAX_AGE_MS = 10 * 60 * 1000

export const DEFAULTS = {
  enabled: true,
  taskName: 'DshRestart',
  delaySeconds: 2,
  settleMs: 1500,
  resumeDelayMs: 3000,
  resumeMaxAgeMs: RESUME_MAX_AGE_MS,
  dryRun: false,
}

function clampNumber(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function defaultDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function defaultExePath() {
  const exe = process.execPath || ''
  if (/deepseek\s*harness/i.test(path.basename(exe))) return exe
  return 'D:\\AI\\DeepSeek Harness.exe'
}

export function resolveConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const root = path.join(defaultDshHome(), 'auto-restart')
  const logFile = typeof c.logFile === 'string' && c.logFile.trim()
    ? c.logFile.trim()
    : path.join(root, 'restart.log')
  const stateFile = typeof c.stateFile === 'string' && c.stateFile.trim()
    ? c.stateFile.trim()
    : path.join(root, 'state.json')
  return {
    enabled: c.enabled === undefined ? DEFAULTS.enabled : Boolean(c.enabled),
    exePath: typeof c.exePath === 'string' && c.exePath.trim() ? c.exePath.trim() : defaultExePath(),
    taskName: typeof c.taskName === 'string' && c.taskName.trim() ? c.taskName.trim() : DEFAULTS.taskName,
    helperScript: typeof c.helperScript === 'string' && c.helperScript.trim()
      ? c.helperScript.trim()
      : path.join(PLUGIN_DIR, 'scripts', 'restart.cmd'),
    delaySeconds: clampNumber(c.delaySeconds, DEFAULTS.delaySeconds, 0, 60),
    settleMs: clampNumber(c.settleMs, DEFAULTS.settleMs, 0, 60_000),
    resumeDelayMs: clampNumber(c.resumeDelayMs, DEFAULTS.resumeDelayMs, 0, 120_000),
    resumeMaxAgeMs: clampNumber(c.resumeMaxAgeMs, DEFAULTS.resumeMaxAgeMs, 10_000, 24 * 60 * 60 * 1000),
    dryRun: Boolean(c.dryRun),
    logFile,
    helperLogFile: path.join(path.dirname(logFile), 'helper.log'),
    stateFile,
  }
}

function ensureDirForFile(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
}

function appendLog(config, text) {
  try {
    ensureDirForFile(config.logFile)
    fs.appendFileSync(config.logFile, `${new Date().toISOString()} ${text}\n`, 'utf8')
  } catch {
    /* 日志写不进去不影响重启；状态文件才是重启后恢复的依据 */
  }
}

function readState(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || raw.version !== STATE_VERSION) return null
    if (raw.phase !== 'collecting' && raw.phase !== 'launching' && raw.phase !== 'resuming') return null
    if (!Array.isArray(raw.requests)) return null
    return raw
  } catch {
    return null
  }
}

function writeState(file, state) {
  ensureDirForFile(file)
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.rmSync(file, { force: true })
      fs.renameSync(tmp, file)
    } catch {
      fs.copyFileSync(tmp, file)
      fs.rmSync(tmp, { force: true })
    }
    if (error) { /* rename 覆盖失败时上面已兜底 */ }
  }
}

function clearState(file) {
  try {
    fs.rmSync(file, { force: true })
  } catch {
    /* ignore */
  }
}

function clipReason(value) {
  if (typeof value !== 'string') return ''
  const s = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim()
  return s.length > MAX_REASON_CHARS ? s.slice(0, MAX_REASON_CHARS) + '…' : s
}

function buildContinuationText(request) {
  const reason = request.reason
    ? request.reason
    : '（调用方没有填写；通常是代码或配置改动需要重启 DSH 才会生效）'
  return [
    '【DSH 自动重启完成】',
    'DSH 已经重启完成，本会话由 dsh-auto-restart 插件自动续接。',
    `重启前登记的原因 / 重启后要做的验证：${reason}`,
    '上一轮在重启前已经正常结束，没有被打断。请继续用户的原始任务：',
    '1. 先确认重启后改动或配置是否已经生效；需要的话运行一次验证。',
    '2. 继续完成重启前约定好的后续步骤；已经完成的不要重复。',
    '3. 如果任务已经全部完成，向用户简短汇报重启完成和验证结果。',
  ].join('\n')
}

function psLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function buildHelperPowerShell(config, dryRun) {
  const inner = `"${config.helperScript}" ${config.delaySeconds} ${dryRun ? 'dry' : '-'} "${config.exePath}" "${config.helperLogFile}" "${config.taskName}"`
  const cmdline = `cmd.exe /d /s /c "${inner}"`
  const script = [
    `$cmd = ${psLiteral(cmdline)}`,
    "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd }",
    "if ($null -eq $r -or $r.ReturnValue -ne 0) { [Console]::Error.WriteLine('WMI Win32_Process.Create failed: ' + $r.ReturnValue); exit 1 }",
    '[Console]::Out.WriteLine($r.ProcessId)',
  ].join('; ')
  return script
}

export function spawnRestartHelper(config, options = {}) {
  const dryRun = Boolean(options.dryRun ?? config.dryRun)
  const script = buildHelperPowerShell(config, dryRun)
  const encoded = Buffer.from(script, 'utf16le').toString('base64')
  const ps = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  return new Promise((resolve, reject) => {
    execFile(
      ps,
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 20_000 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = String(stderr || '').trim()
          reject(new Error(`WMI launcher failed: ${error.message}${detail ? ` (${detail})` : ''}`))
          return
        }
        const lines = String(stdout || '').trim().split(/\r?\n/).filter(Boolean)
        const pid = Number(lines[lines.length - 1])
        if (!Number.isFinite(pid) || pid <= 0) {
          reject(new Error('WMI launcher returned no process id'))
          return
        }
        resolve({ pid })
      },
    )
  })
}

/**
 * @param {import('cordis').Context} ctx
 * @param {unknown} rawConfig
 * @param {{ spawnHelper?: typeof spawnRestartHelper }} [deps]
 */
export function apply(ctx, rawConfig, deps = {}) {
  const config = resolveConfig(rawConfig)
  if (!config.enabled) return

  const spawnHelper = deps.spawnHelper || spawnRestartHelper
  const now = () => Date.now()

  let disposed = false
  const timers = new Set()
  let launchTimer = null
  let launching = false

  function later(fn, ms) {
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (disposed) return
      Promise.resolve()
        .then(fn)
        .catch((error) => appendLog(config, `[error] ${error?.message ?? error}`))
    }, Math.max(0, ms))
    timers.add(timer)
    return timer
  }

  function cancelTimer(timer) {
    if (!timer) return
    clearTimeout(timer)
    timers.delete(timer)
  }

  function sleep(ms) {
    return new Promise((resolve) => later(resolve, ms))
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      disposed = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
      launchTimer = null
    }, 'dsh-auto-restart: timers')
  }

  function notifySessions(requests, text) {
    for (const request of requests) {
      try {
        Promise.resolve(ctx.sessionController.prompt({
          requestId: randomUUID(),
          sessionId: request.sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        }, new AbortController().signal)).catch((error) => {
          appendLog(config, `notify session=${request.sessionId} failed: ${error?.message ?? error}`)
        })
      } catch (error) {
        appendLog(config, `notify session=${request.sessionId} failed: ${error?.message ?? error}`)
      }
    }
  }

  async function resumeRequests(state, entries) {
    if (disposed) return
    for (const request of entries) {
      if (request.resumedAt) continue
      const shouldContinue = request.continueAfterRestart !== false
      if (!shouldContinue) {
        request.resumedAt = now()
        request.continued = false
        delete request.resumeError
        appendLog(config, `restart finished; session=${request.sessionId} chose not to continue`)
        state.updatedAt = now()
        try { writeState(config.stateFile, state) } catch (error) {
          appendLog(config, `failed to update skipped state: ${error?.message ?? error}`)
        }
        continue
      }
      if (!request.resumeRequestId) {
        request.resumeRequestId = randomUUID()
        state.updatedAt = now()
        try { writeState(config.stateFile, state) } catch (error) {
          appendLog(config, `failed to persist resumeRequestId for session=${request.sessionId}: ${error?.message ?? error}`)
        }
      }
      const text = buildContinuationText(request)
      let lastError = null
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const result = await ctx.sessionController.prompt({
            requestId: request.resumeRequestId,
            sessionId: request.sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
          }, new AbortController().signal)
          if (!result || result.accepted !== true) throw new Error('prompt was not accepted')
          lastError = null
          break
        } catch (error) {
          lastError = error
          appendLog(config, `resume prompt session=${request.sessionId} attempt=${attempt} failed: ${error?.message ?? error}`)
          if (String(error?.code ?? '').includes('not-found') || /session.*not found|unknown session/i.test(String(error?.message ?? ''))) break
          if (attempt < 3) await sleep(3000)
          if (disposed) return
        }
      }
      if (lastError === null) {
        request.resumedAt = now()
        request.continued = true
        appendLog(config, `resumed session=${request.sessionId} requestId=${request.resumeRequestId}`)
      } else {
        request.resumeError = String(lastError?.message ?? lastError).slice(0, 500)
        appendLog(config, `resume failed session=${request.sessionId}: ${request.resumeError}`)
      }
      state.updatedAt = now()
      try { writeState(config.stateFile, state) } catch (error) {
        appendLog(config, `failed to update resume state: ${error?.message ?? error}`)
      }
      if (disposed) return
    }
    const continued = state.requests.filter((request) => request.resumedAt && request.continued === true).length
    const skipped = state.requests.filter((request) => request.resumedAt && request.continued === false).length
    appendLog(config, `restart resume complete: continued=${continued} skipped=${skipped} total=${state.requests.length}`)
    clearState(config.stateFile)
  }

  function scheduleResume(state) {
    later(() => {
      const latest = readState(config.stateFile)
      if (!latest || latest.phase !== 'resuming' || latest.resumeHostPid !== process.pid) return
      void resumeRequests(latest, latest.requests)
    }, config.resumeDelayMs)
  }

  async function rehydrateCollecting(state) {
    for (const request of state.requests) {
      if (request.ready) continue
      try {
        const sessionState = await ctx.sessionController.state({ sessionId: request.sessionId }, new AbortController().signal)
        if (sessionState && sessionState.running === false) markSessionTurnEnded(request.sessionId)
      } catch (error) {
        appendLog(config, `rehydrate session=${request.sessionId} failed: ${error?.message ?? error}`)
      }
    }
  }

  function scheduleLaunch() {
    if (launching || launchTimer || disposed) return
    launchTimer = later(() => {
      launchTimer = null
      void maybeLaunch()
    }, config.settleMs)
  }

  function markSessionTurnEnded(sessionId) {
    const state = readState(config.stateFile)
    if (!state || state.hostPid !== process.pid || state.phase !== 'collecting') return
    const request = state.requests.find((item) => item.sessionId === sessionId)
    if (!request || request.ready) return
    request.ready = true
    request.readyAt = now()
    state.updatedAt = now()
    try {
      writeState(config.stateFile, state)
    } catch (error) {
      appendLog(config, `failed to mark turn end session=${sessionId}: ${error?.message ?? error}`)
      return
    }
    const waiting = state.requests.filter((item) => !item.ready).length
    appendLog(config, `turn ended session=${sessionId} waiting=${waiting}`)
    if (waiting === 0) scheduleLaunch()
  }

  async function maybeLaunch() {
    if (launching || disposed) return
    let state = readState(config.stateFile)
    if (!state || state.hostPid !== process.pid || state.phase !== 'collecting') return
    if (!state.requests.length || state.requests.some((request) => !request.ready)) return

    launching = true
    try {
      for (const request of state.requests) {
        const session = ctx.sessions.get(request.sessionId)
        if (!session) continue
        try {
          await ctx.sessions.flush(session)
          appendLog(config, `flushed session=${request.sessionId}`)
        } catch (error) {
          appendLog(config, `flush session=${request.sessionId} failed: ${error?.message ?? error}`)
        }
      }
      if (disposed) return

      state = readState(config.stateFile)
      if (!state || state.hostPid !== process.pid || state.phase !== 'collecting') return
      if (!state.requests.length || state.requests.some((request) => !request.ready)) return

      state.phase = 'launching'
      state.launchId = randomUUID()
      state.launchedAt = now()
      state.updatedAt = state.launchedAt
      writeState(config.stateFile, state)
      appendLog(config, `launching restart: sessions=${state.requests.map((request) => request.sessionId).join(',')}`)

      let helperPid = null
      let lastError = null
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        try {
          const spawned = await spawnHelper(config, { dryRun: config.dryRun })
          helperPid = spawned && spawned.pid !== undefined ? spawned.pid : null
          lastError = null
          break
        } catch (error) {
          lastError = error
          appendLog(config, `helper spawn attempt=${attempt} failed: ${error?.message ?? error}`)
          if (attempt < 3) await sleep(3000)
          if (disposed) return
        }
      }
      if (lastError === null) {
        if (config.dryRun) {
          clearState(config.stateFile)
          appendLog(config, `restart helper dry-run launched pid=${helperPid}; state cleared`)
        } else {
          state.helperPid = helperPid
          state.updatedAt = now()
          writeState(config.stateFile, state)
          appendLog(config, `restart helper launched pid=${helperPid}`)
        }
      } else {
        appendLog(config, `restart launch failed permanently: ${lastError?.message ?? lastError}`)
        clearState(config.stateFile)
        notifySessions(
          state.requests,
          `【DSH 自动重启失败】\n自动重启没能启动（${lastError?.message ?? lastError}）。本轮没有中断，请检查后重试。`,
        )
      }
    } catch (error) {
      appendLog(config, `maybeLaunch failed: ${error?.message ?? error}`)
    } finally {
      launching = false
    }
  }

  ctx.tools.register({
    name: 'dsh_restart',
    description: [
      '安全重启 DeepSeek Harness（DSH）桌面应用。',
      '重启会等调用本工具的这一轮回复正常结束后才执行，所以不会打断当前任务。',
      '你必须自行判断重启后是否还需要继续任务，并通过 continueAfterRestart 告诉插件：',
      '重启只是为了加载新代码或配置，重启后还有验证或未完成步骤 → true；当前任务已经全部做完、重启只是收尾 → false。',
      '选 true 时插件会在重启后自动给本会话发续接命令；选 false 时重启后不会自动唤醒本会话。',
      '适合代码或配置改动需要重启 DSH 才生效时调用。',
      '调用后不要再调用其他工具：用一两句话结束本轮，说明马上重启以及（如果选 true）重启后要接着做什么。',
    ].join(''),
    parameters: {
      type: 'object',
      properties: {
        reason: {
          type: 'string',
          description: '为什么重启、重启后需要验证或继续做什么。会写进重启后的续接消息里。',
        },
        continueAfterRestart: {
          type: 'boolean',
          description: '由你根据任务自行判断：重启后还需要继续验证或收尾就填 true，插件会自动发续接命令；当前任务已全部结束、重启后无需再自动继续就填 false。',
        },
      },
      required: ['continueAfterRestart'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
      render(_args, value) {
        return [{ type: 'text', text: value.text }]
      },
    },
    async execute(args, exec) {
      const sessionId = String(exec?.agent?.id ?? '')
      if (!sessionId) throw new Error('无法确定当前会话')
      if (typeof args?.continueAfterRestart !== 'boolean') {
        throw new Error('continueAfterRestart 必须是布尔值：重启后还要继续任务填 true，否则填 false')
      }
      const continueAfterRestart = args.continueAfterRestart
      const reason = clipReason(args?.reason ?? '')
      const timestamp = now()

      let state = readState(config.stateFile)
      if (state && state.phase === 'resuming' && state.resumeHostPid === process.pid) {
        return {
          text: 'DSH 刚刚完成重启，续接流程还在进行中。请现在结束本轮，不要调用其他工具；续接消息随后会到达本会话。',
        }
      }
      if (state && state.phase === 'launching' && state.hostPid === process.pid) {
        return {
          text: 'DSH 自动重启已经在进行中。请立刻结束本轮，不要再调用任何工具，用一两句话告诉用户正在重启。',
        }
      }
      if (!state || state.hostPid !== process.pid || state.phase !== 'collecting') {
        state = {
          version: STATE_VERSION,
          phase: 'collecting',
          hostPid: process.pid,
          createdAt: timestamp,
          updatedAt: timestamp,
          requests: [],
        }
      }

      const existing = state.requests.find((request) => request.sessionId === sessionId)
      if (existing) {
        if (reason) existing.reason = reason
        existing.continueAfterRestart = continueAfterRestart
        existing.requestedAt = timestamp
        existing.ready = false
        delete existing.readyAt
      } else {
        state.requests.push({
          sessionId,
          reason,
          continueAfterRestart,
          requestedAt: timestamp,
          ready: false,
        })
      }
      state.updatedAt = timestamp
      try {
        writeState(config.stateFile, state)
      } catch (error) {
        throw new Error('无法保存自动重启登记：' + (error?.message ?? error))
      }
      appendLog(config, `restart requested session=${sessionId} reason=${JSON.stringify(reason)} continueAfterRestart=${continueAfterRestart}`)
      const dryNote = config.dryRun ? '\n（当前是 dryRun 测试模式：只验证启动链路，不会真的杀掉 DSH。）' : ''
      const ack = continueAfterRestart
        ? [
            '已登记自动重启：等本会话这一轮回复正常结束后，DSH 会自动重启，并在重启后自动续接本会话。',
            '请现在立刻结束本轮：不要再调用其他工具，直接用一两句话告诉用户「马上重启，重启后我会自动继续」，并把重启后需要接着做的下一步写清楚。',
          ]
        : [
            '已登记自动重启：等本会话这一轮回复正常结束后，DSH 会自动重启。',
            '你选择了重启后不自动续接本会话；请现在结束本轮，不要再调用其他工具，用一两句话告诉用户「马上重启，重启后不会自动继续；需要时再发消息叫我」，必要时说明重启后用户该做什么。',
          ]
      return {
        text: ack.join('\n') + dryNote,
      }
    },
  })

  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'turn/end') return
    const sessionId = String(session?.id ?? '')
    if (sessionId) markSessionTurnEnded(sessionId)
  })

  // 启动时接管上一次进程留下的重启状态。
  const state = readState(config.stateFile)
  if (!state) return
  const fresh = now() - Number(state.launchedAt ?? state.updatedAt ?? 0) <= config.resumeMaxAgeMs
  if (state.phase === 'launching' && state.hostPid !== process.pid) {
    if (!fresh) {
      appendLog(config, `clearing stale launching state hostPid=${state.hostPid}`)
      clearState(config.stateFile)
      return
    }
    appendLog(config, `new host pid=${process.pid} picks up restart launched by old pid=${state.hostPid}`)
    state.phase = 'resuming'
    state.resumeHostPid = process.pid
    state.resumingAt = now()
    state.updatedAt = now()
    for (const request of state.requests) {
      if (request.continueAfterRestart !== false && !request.resumeRequestId) request.resumeRequestId = randomUUID()
      request.resumedAt = 0
      delete request.resumeError
      delete request.continued
    }
    try {
      writeState(config.stateFile, state)
    } catch (error) {
      appendLog(config, `failed to persist resuming state: ${error?.message ?? error}`)
    }
    scheduleResume(state)
  } else if (state.phase === 'launching' && state.hostPid === process.pid) {
    appendLog(config, 'restart helper already in flight in this host')
  } else if (state.phase === 'resuming' && state.resumeHostPid === process.pid) {
    if (state.requests.every((request) => request.resumedAt)) {
      appendLog(config, 'restart resume already handled in this host; clearing state')
      clearState(config.stateFile)
    } else {
      appendLog(config, 'restart resume pending in this host; re-scheduling')
      scheduleResume(state)
    }
  } else if (state.phase === 'resuming' && state.resumeHostPid !== process.pid) {
    if (!fresh) {
      appendLog(config, `clearing stale resuming state hostPid=${state.resumeHostPid}`)
      clearState(config.stateFile)
      return
    }
    appendLog(config, `retrying resume from crashed host pid=${state.resumeHostPid} in pid=${process.pid}`)
    state.resumeHostPid = process.pid
    state.updatedAt = now()
    try {
      writeState(config.stateFile, state)
    } catch (error) {
      appendLog(config, `failed to persist retrying resume state: ${error?.message ?? error}`)
    }
    scheduleResume(state)
  } else if (state.phase === 'collecting' && state.hostPid === process.pid) {
    appendLog(config, 'plugin reloaded while collecting; reattaching to pending restart requests')
    later(() => { void rehydrateCollecting(state) }, 100)
  } else {
    appendLog(config, `clearing stale restart state phase=${state.phase} hostPid=${state.hostPid}`)
    clearState(config.stateFile)
  }
}
