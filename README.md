# DSH 自动重启

给 DSH 会话一个 `dsh_restart` 工具：重启会等调用方这一轮回复正常结束再执行，不会把当前任务拦腰截断；是否在重启后自动继续任务由 AI 自己判断。

## 用法

会话里由模型调用：

```text
dsh_restart({
  reason: "加载刚刚改完的插件代码；重启后验证工具列表里出现 dsh_restart",
  continueAfterRestart: true
})
```

- `continueAfterRestart` 是必填布尔值，由 AI 根据任务自行判断：
  - `true`：重启只是为了加载改动，重启后还有验证或未完成步骤，需要本会话自动接着做。
  - `false`：当前任务已经全部完成，重启只是让改动生效，重启后不需要自动继续。
- 调用后插件只登记请求，不会立刻杀进程。
- 模型收到工具结果后应结束本轮；插件等到该会话的 `turn/end`、并且把会话日志刷盘之后，才真正触发重启。
- 重启完成后，插件在新进程启动时读回登记：只有 `continueAfterRestart: true` 的会话会收到续接消息（`【DSH 自动重启完成】...`），模型会在新回合里继续验证/收尾；选 `false` 的会话不会收到消息、也不会被自动唤醒。
- 多个会话同时登记时，会等这些调用方这一轮都结束再重启；重启后按各自的 `continueAfterRestart` 分别处理。
- 如果已有重启在途，再调用 `dsh_restart` 会提示立刻结束本轮。

## 机制

1. 插件把状态写到 `~/.dsh/auto-restart/state.json`，日志写到 `~/.dsh/auto-restart/restart.log`。
2. 等调用方 `turn/end` 后，调用 `ctx.sessions.flush()` 确保日志落盘，再把状态改成 `launching`。
3. 通过 WMI（`Invoke-CimMethod Win32_Process Create`）把 `scripts/restart.cmd` 起成 `WmiPrvSE` 的子进程，脱离 DSH 的 Windows Job Object，所以杀 DSH 不会把重启脚本一起带走。
4. `restart.cmd` 等待延迟后 `taskkill` 旧进程，等旧进程彻底退出，再用计划任务 `DshRestart` 拉起 `D:\AI\DeepSeek Harness.exe`；计划任务失败时依次用直接 `start`、`explorer.exe` 兜底。
5. 新进程里的插件看到 `launching` 且 `hostPid` 是旧进程，会在启动稳定后逐个读取 `continueAfterRestart`：为 `true` 的通过 `sessionController.prompt` 发续接消息（复用持久化的 `requestId`，重试不会插入重复消息），为 `false` 的只记日志并跳过。

## 边界

- 只支持 Windows 桌面版 DSH；依赖 WMI 和现有的 `DshRestart` 计划任务（没有任务时会走兜底启动）。
- 重启只会等待**调用 `dsh_restart` 的会话**结束当前轮；重启那一刻其他正在运行的会话仍可能被打断。
- 如果调用方这一轮一直不结束，重启会一直等下去（这是为了不打断它）。
- 不会热重载已链接的模块；它做的事就是重启整个 DSH 进程。
- `dryRun: true` 只验证 WMI/脚本启动链路并写日志，不会杀进程；测试后状态会被清掉。

## 配置

在 profile 的 `cordis.patch.yml` 里覆盖 `auto-restart` 行的配置即可（都是可选项）：

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 关闭插件 |
| `exePath` | 当前 DSH 的 exe（识别不到时 `D:\AI\DeepSeek Harness.exe`） | 重启后要拉起的程序 |
| `taskName` | `DshRestart` | 用于重新拉起 DSH 的计划任务名 |
| `delaySeconds` | `2` | helper 启动后等待几秒再杀进程 |
| `settleMs` | `1500` | `turn/end` 后等待多久再启动 helper |
| `resumeDelayMs` | `3000` | 新进程加载插件后等待多久再发续接消息 |
| `resumeMaxAgeMs` | `600000` | 超过这个时间的遗留 launching 状态不续接 |
| `dryRun` | `false` | 只跑启动链路，不真杀进程 |

## 数据

- 状态：`~/.dsh/auto-restart/state.json`
- 插件日志：`~/.dsh/auto-restart/restart.log`
- helper 日志：`~/.dsh/auto-restart/helper.log`

## 安装

从 GitHub 克隆到本地后安装：

```bash
git clone https://github.com/int1234/dsh-auto-restart.git D:/dsh-plugins/dsh-auto-restart
```

```text
plugin_manager install_bundle target "D:/dsh-plugins/dsh-auto-restart"
```

或：**Plugins** > **Add plugin** 选择克隆下来的目录。

仓库地址：<https://github.com/int1234/dsh-auto-restart>

## 测试

```text
node tests/smoke.mjs
```
