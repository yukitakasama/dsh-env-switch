/**
 * env-switch 插件离线验证：用全局 dsh 运行时（cordis + settings + shell-env + system-prompt + commands）
 * 加载插件，执行 /env 查看与切换，验证设置持久化与动态提示渲染。
 * 用隔离的 DSH_HOME，避免污染真实用户设置。
 * 运行：node env-switch/verify-env.mjs
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// 隔离 DSH_HOME：settings-file 写到临时目录。
const isoHome = mkdtempSync(join(tmpdir(), 'env-switch-verify-'))
process.env.DSH_HOME = isoHome

const G = 'C:/Users/yuki/AppData/Local/npm-cache/_npx/1e7f6d9597241db0/node_modules/@deepseek-ai/'
const load = (spec) => import(pathToFileURL(G + spec).href)

const { Context } = await load('cordis/lib/index.js')
const { default: SessionStore, SessionId } = await load('dsh-session/lib/index.js')
const { default: CommandRuntime } = await load('dsh-commands/lib/index.js')
const settingsFile = (await import(pathToFileURL(G + 'dsh-settings-file/lib/index.js').href)).default
const shellEnv = await import(pathToFileURL(G + 'dsh-shell-env/lib/index.js').href)
const systemPrompt = (await import(pathToFileURL(G + 'dsh-system-prompt/lib/index.js').href)).default
const plugin = await import(pathToFileURL('D:/deepseek harness cli/env-switch/src/index.ts').href)

const ctx = new Context()
await ctx.plugin(SessionStore)
await ctx.plugin(CommandRuntime)
await ctx.plugin(settingsFile)
await ctx.plugin(shellEnv)
await ctx.plugin(systemPrompt)
await ctx.plugin(plugin)

const session = ctx.sessions.create(SessionId('env-verify'))
const agent = { id: session.id, session }
const execute = (line) => ctx.commands.execute(agent, line, new AbortController().signal)

let failed = false
const check = (ok, label, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`)
  if (!ok) failed = true
}

// 1. /env 查看：默认 git-bash。
const view = await execute('/env')
const viewText = view?.result.kind === 'success' ? view.result.text : ''
check(viewText.includes('git-bash') && viewText.includes('当前运行环境'), '/env 查看默认环境', viewText.split('\n')[0])

// 2. /env pwsh 切换。
const switched = await execute('/env pwsh')
const switchText = switched?.result.kind === 'success' ? switched.result.text : ''
check(switchText.includes('PowerShell'), '/env pwsh 切换', switchText.split('\n')[0])

// 3. 切换后 /env 显示新环境。
const view2 = await execute('/env')
const view2Text = view2?.result.kind === 'success' ? view2.result.text : ''
check(view2Text.includes('pwsh') && view2Text.includes('▶ pwsh'), '/env 切换后反映新环境', view2Text.split('\n')[0])

// 4. 非法环境被拒绝。
const bad = await execute('/env windows')
check(bad?.result.kind === 'error' && bad.result.text.includes('未知环境'), '/env 拒绝非法环境', bad?.result.text.split('\n')[0] ?? '')

// 5. 重复切换幂等。
const same = await execute('/env pwsh')
check(same?.result.kind === 'success' && same.result.text.includes('当前已经是'), '/env 重复切换幂等', same?.result.text.split('\n')[0] ?? '')

// 6. settings 文件持久化（隔离 DSH_HOME 下）。
const settingsPath = join(isoHome, 'settings.yaml')
const persisted = readFileSync(settingsPath, 'utf8')
check(persisted.includes('pwsh'), 'settings 持久化写入', settingsPath)

// 7. system-prompt section 动态渲染（实时性核心）：切换后下一次组装即反映新环境。
const renderSection = async () => {
  const assembly = await ctx.systemPrompt.assemble({})
  return assembly.sections.find(s => s.name === 'env-switch/current')?.text ?? ''
}
await execute('/env bash')
const t1 = await renderSection()
check(t1.includes('Linux / Bash') && t1.includes('ls、grep'), 'section 渲染 bash 环境', t1.split('\n')[0])
await execute('/env pwsh')
const t2 = await renderSection()
check(t2.includes('Windows PowerShell') && t2.includes('Get-ChildItem'), 'section 切换后实时渲染 pwsh', t2.split('\n')[0])
await execute('/env git-bash')
const t3 = await renderSection()
check(t3.includes('Git Bash') && t3.includes('/c/Users'), 'section 渲染 git-bash 环境', t3.split('\n')[0])

try { await ctx.stop() } catch { /* 清理非关键 */ }
if (failed) {
  console.error('env-switch 验证失败')
  process.exit(1)
}
console.log('env-switch 验证通过 ✅（隔离 DSH_HOME：' + isoHome + '）')
process.exit(0)
