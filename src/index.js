/**
 * dsh-file-context-subagent — 宿主半边入口。
 *
 * 注册 `subagent_with_files`：像官方 `subagent` 一样启动子代理，但额外接受
 * 一个文件路径列表，把那些文件的内容一并送进子代理的开场提示词。
 *
 * ## 内容在哪一层进提示词
 *
 * 父侧只写**路径清单**，正文由子代理在自己的 `agent/pre-step` 里展开。
 * 理由是父会话日志不该背负文件正文：父代理不需要看这些内容，而工具参数
 * 会完整落进父会话日志，几个大文件就能把父会话的上下文吃掉。
 *
 * 代价说实话：**子代理必须与父代理同机、能读到那些路径**。同机内置后端
 * （spawn/fork）成立；跨机后端（acp/codex 等）不成立，见 README。
 *
 * ## 为什么 `dsh-tools` 用动态 import
 *
 * `@deepseek-ai/dsh-tools` 正常安装时由宿主的解析层提供，但静态 import 会在
 * 解析不到时让**整个插件模块加载失败**，宿主连一条有用的报错都拿不到。
 * 动态 import 能把它变成一条明确说明「怎么修」的错误。
 * 这不是本插件的发明：同目录的 `dsh-camera` 在真实环境里就是这么做的。
 *
 * ## 为什么加载期异常不往上抛
 *
 * 一个插件毛病不该让宿主起不来。出错就记日志并留空 disposer，
 * 需要排查时设 `DSH_FILE_CONTEXT_SUBAGENT_DEBUG=1` 让异常重新抛出来。
 *
 * @module dsh-file-context-subagent
 */

import { resolve as resolveConfig } from './config.js'
import { expandMarked } from './expand.js'
import { DESCRIPTION, PARAMETERS, runWithFiles } from './tool.js'

export const name = 'file-context-subagent'

/**
 * `tools` 是硬依赖：没有它这个插件没有任何意义。
 * `subagents` / `fs` 用 `ctx.inject` 门控 —— 它们可能晚于本插件就绪，
 * 裸读属性会让整条插件挂载失败，而正确的语义是「等它到了再工作」。
 */
export const inject = ['tools']

/**
 * 解析宿主的 `@deepseek-ai/dsh-tools`。
 * @returns `defineTool` 函数。
 */
async function loadDefineTool() {
  try {
    const module = await import('@deepseek-ai/dsh-tools')
    if (typeof module?.defineTool === 'function') return module.defineTool
  } catch {
    // 落到下面的明确报错，不吞掉结论。
  }
  throw new Error(
    'file-context-subagent cannot resolve @deepseek-ai/dsh-tools. Install it as a profile bundle so the '
    + 'harness resolver supplies it, then restart DSH.',
  )
}

/**
 * 插件入口。加载期异常不允许拖垮宿主启动。
 * @param ctx - 宿主上下文。
 * @param config - 插件配置。
 * @returns 空 disposer；真正的注销由 ctx.effect 管理。
 */
export async function apply(ctx, config) {
  try {
    await registerAll(ctx, config)
  } catch (error) {
    try {
      ctx?.logger?.error?.(`[file-context-subagent] failed to load: ${error?.stack ?? error}`)
    } catch {
      // 连日志都写不了时只能放弃，但不能因此让宿主起不来。
    }
    if (process.env.DSH_FILE_CONTEXT_SUBAGENT_DEBUG) throw error
  }
  return () => {}
}

/**
 * 注册工具与子代理侧展开。
 * @param ctx - 宿主上下文。
 * @param config - 插件配置。
 */
async function registerAll(ctx, config) {
  const defineTool = await loadDefineTool()
  const settings = resolveConfig(config)

  ctx.inject(['subagents'], (scoped) => {
    const definition = defineTool({
      name: settings.toolName,
      description: DESCRIPTION,
      parameters: PARAMETERS,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true, const: 'activation' },
            subagentId: { type: 'string', required: true },
            attached: { type: 'number', required: true },
            skipped: { type: 'number', required: true },
          },
        },
        render: (_args, value) => [{
          type: 'text',
          text: 'started subagent ' + value.subagentId
            + ' with ' + value.attached + ' file(s) attached'
            + (value.skipped > 0 ? ', ' + value.skipped + ' not included' : ''),
        }],
      },
      isConcurrencySafe: () => true,
      execute: (args, exec) => runWithFiles(scoped, exec, args, settings),
    })

    scoped.effect(() => scoped.tools.register(definition), 'file-context-subagent: tool')
  })

  // 子代理侧展开：它自己那条消息里的路径清单，在它的 pre-step 里变成正文。
  ctx.inject(['fs'], (scoped) => {
    scoped.on('agent/pre-step', async ({ messages }, next) => {
      // 总是先委派给下游，再只替换 messages：直接返回会短路整条链
      // （其它插件的改写、宿主的运行时上下文注入全部失效）。
      const decision = await next()
      if (decision.kind !== 'enter') return decision
      const expanded = await expandMarked(decision.messages, scoped, settings)
      if (expanded === decision.messages) return decision
      // 展开 decision 而不是重建对象：`startsRequestSeries` 之类的字段必须保留。
      return { ...decision, messages: expanded }
    })
  })
}
