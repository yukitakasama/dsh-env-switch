/**
 * env-switch —— 运行环境切换插件。
 *
 * 在 WebUI 通过 `/env` 命令切换 agent 的运行环境与命令方言（bash / pwsh / git-bash）。
 * 切换**实时生效**：环境状态存入 settings，系统提示的"当前环境"段落每次请求时动态渲染，
 * 因此下一次发送消息或开启新会话时，模型即可感知运行环境与可用命令已改变。
 *
 * 三件事：
 * 1) `/env [bash|pwsh|git-bash]` —— 查看/切换环境（settings 持久化，跨会话生效）。
 * 2) system-prompt section —— 动态注入当前环境的命令方言与执行指导。
 * 3) `DSH_SHELL_DIALECT` —— 注册到 shell-env，模型在 shell 里可用 `$env:DSH_SHELL_DIALECT` 查询。
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { settingsNamespace } from '@deepseek-ai/dsh-settings'
import type { DshEnvironmentKey } from '@deepseek-ai/dsh-shell'
// Type-only: resolves ctx.shellEnv 的声明合并（ShellEnvRegistry 注册在 @deepseek-ai/dsh-shell-env）。
import type {} from '@deepseek-ai/dsh-shell-env'

export const name = 'env-switch'

/** 本插件依赖的服务：命令注册表、系统提示组装、settings 持久化、shell 环境注册表。 */
export const inject = ['commands', 'systemPrompt', 'settings', 'shellEnv']

/** 可选环境（命令方言）标识。 */
export type ShellDialect = 'bash' | 'pwsh' | 'git-bash'

/** 部署可配置项。 */
export interface Config {
  /** 默认运行环境（新用户首次使用 /env 前的环境）。 */
  defaultShell: ShellDialect
}

/** Schemastery 配置 schema。 */
export const Config: Schema<Config> = Schema.object({
  defaultShell: Schema.union(['bash', 'pwsh', 'git-bash']).default('git-bash'),
})

/** 运行环境状态的 settings 命名空间（归本插件所有）。 */
const NS = settingsNamespace('env')

/** settings 里持久化的环境状态。 */
interface EnvSettings {
  shell: ShellDialect
}

/** 每个环境的中文标签。 */
const ENV_LABELS: Record<ShellDialect, string> = {
  bash: 'Linux / Bash',
  pwsh: 'Windows PowerShell（pwsh）',
  'git-bash': 'Git Bash（Windows 上的 bash）',
}

/** 每个环境的命令约定与执行指导（注入系统提示，模型每次请求可见）。 */
const ENV_GUIDANCE: Record<ShellDialect, string> = {
  bash: [
    '命令方言：bash（ls、grep、sed、awk、find、curl、git …），POSIX 风格路径（/tmp、/home/…）。',
    '环境变量用 $VAR；管道、重定向、变量替换按 bash 语法。',
  ].join(' '),
  pwsh: [
    '命令方言：PowerShell（Get-ChildItem、Select-String、Set-Location、Invoke-WebRequest …），原生 Windows 路径（C:\\...）。',
    '环境变量用 $env:NAME；别名、管道按 PowerShell 语义。',
    '通过 shell 工具执行时用 pwsh -NoProfile -NonInteractive -Command "..." 包装，确保命令在 PowerShell 中运行。',
  ].join(' '),
  'git-bash': [
    '命令方言：bash（ls、grep、sed …）。',
    '路径两种形式都可用：Windows 形式（C:\\Users\\...）或 Git Bash 形式（/c/Users/...）；通过 shell 工具以 bash 语法执行。',
  ].join(' '),
}

/** 合法环境标识（用于 /env 参数校验与提示）。 */
const DIALECTS: readonly ShellDialect[] = ['bash', 'pwsh', 'git-bash']

const success = (text: string): CommandResult => ({ kind: 'success', text })
const error = (text: string): CommandResult => ({ kind: 'error', text })

/**
 * 渲染当前环境的系统提示段落。
 * @param shell - 当前环境标识。
 * @returns 给模型的完整环境说明。
 */
function renderEnvGuidance(shell: ShellDialect): string {
  return [
    `当前运行环境：${ENV_LABELS[shell]}。`,
    ENV_GUIDANCE[shell],
    '编写命令时遵循上述方言；如果你不确定命令在当前环境的写法，先用只读命令探查。',
  ].join(' ')
}

/**
 * /env 命令处理：查看或切换运行环境。
 * @param ctx - 插件上下文（shell 环境注册表用）。
 * @param invocation - 命令调用。
 * @param current - settings 读取函数（当前环境）。
 * @param setShell - settings 写入函数（切换环境）。
 */
function envHandler(
  invocation: CommandInvocation,
  current: () => ShellDialect,
  setShell: (shell: ShellDialect) => Promise<void>,
): CommandResult | Promise<CommandResult> {
  const argument = invocation.rawInput.trim()
  if (argument === '' || argument === 'list') {
    const rows = DIALECTS.map(dialect => `${dialect === current() ? '▶ ' : '  '}${dialect} — ${ENV_LABELS[dialect]}`)
    return success([
      `当前运行环境：${ENV_LABELS[current()]}（${current()}）`,
      '可用环境：',
      ...rows,
      '用法：/env <名称> 切换；下一次发送消息或新会话后生效。',
    ].join('\n'))
  }
  const target = DIALECTS.find(dialect => dialect === argument)
  if (target === undefined) {
    return error(`未知环境 "${argument}"（可用：${DIALECTS.join(' / ')}）`)
  }
  if (target === current()) {
    return success(`当前已经是 ${ENV_LABELS[target]}。`)
  }
  return setShell(target).then(() => success(
    `已切换到 ${ENV_LABELS[target]}。下一次发送消息或新会话后，模型将按该环境的命令约定工作。`,
  ))
}

/**
 * 插件入口：注册 /env 命令、动态环境提示段落与 DSH_SHELL_DIALECT 环境变量。
 * @param ctx - 插件上下文。
 * @param config - 校验并填充默认值后的配置。
 */
export function apply(ctx: Context, config: Config): void {
  // settings 命名空间：默认取部署配置的 defaultShell。
  const scope = ctx.settings.register<EnvSettings>(NS, Schema.object({
    shell: Schema.union(['bash', 'pwsh', 'git-bash']).default(config.defaultShell),
  }))

  // 系统提示段落：text 是函数，每次请求组装时重新读取当前环境 —— 切换实时生效。
  ctx.systemPrompt.section({
    name: 'env-switch/current',
    order: 150,
    text: () => renderEnvGuidance(scope.get().shell),
  })

  // shell 环境变量：模型每次 shell 调用都能查到当前方言。
  ctx.shellEnv.register({
    name: 'env-switch',
    variables: {
      DSH_SHELL_DIALECT: {
        description: '当前运行环境的命令方言：bash、pwsh 或 git-bash。编写命令时遵循该方言。',
      },
    },
    resolve: () => ({ DSH_SHELL_DIALECT: scope.get().shell } satisfies Partial<Record<DshEnvironmentKey, string>>),
  })

  // /env 命令。
  ctx.commands.register({
    name: 'env',
    displayName: '环境',
    description: '查看或切换运行环境（bash / pwsh / git-bash），下一次消息后生效',
    input: { hint: '[bash|pwsh|git-bash]' },
    handler: invocation => envHandler(invocation, () => scope.get().shell, shell => scope.update({ shell })),
  })
}
