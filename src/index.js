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
 * ## 为什么本插件不 import 任何 `@deepseek-ai/*`
 *
 * 独立目录的插件从**自己的**目录解析 import，不共享 dsh 的 `node_modules`。
 * 实测：从本插件目录跑 `node -e "import('@deepseek-ai/dsh-tools')"` 直接
 * `ERR_MODULE_NOT_FOUND` —— 而在 dsh 进程里，那会变成「工具注册静默失败」，
 * 模型看不到工具，界面上却没有任何报错。
 *
 * 所以工具定义是手写的普通对象（见 `tool.js` 的 `buildDefinition`），
 * 不经过 `defineTool`。
 *
 * ## 加载期不吞错
 *
 * 早先的版本把 `apply` 的异常 catch 住只记日志，结果工具没注册却毫无提示，
 * 排查时误以为是「装配成功」。现在只对**配置校验失败**做明确报告并放弃挂载，
 * 其余异常一律抛出 —— 让装配层给出可见的失败。
 *
 * @module dsh-file-context-subagent
 */

import { resolve as resolveConfig } from './config.js'
import { expandMarked } from './expand.js'
import { buildDefinition } from './tool.js'

export const name = 'file-context-subagent'

/**
 * 依赖声明。
 *
 * 三个都必须声明在这里，不能只靠 `ctx.inject` 门控：`apply` 里直接用 `ctx.fs`
 * （路径登记）和 `ctx.subagents`（启动子代理）。漏掉 `fs` 的后果很安静——
 * `ctx.fs.resolve` 抛「without inject」，被 catch 当成「文件不存在」，
 * 于是每次调用都得到 `0 attached, 1 not included`，而工具本身报告成功。
 *
 * 与官方 `tool-subagent` 一致：它也是插件级 `inject` + `apply` 里直接用 `ctx`。
 */
export const inject = ['tools', 'subagents', 'fs']

/**
 * 挂载工具与子代理侧展开。
 * @param ctx - 宿主上下文。
 * @param config - 插件配置。
 */
export function apply(ctx, config) {
  const settings = resolveConfig(config)

  const definition = buildDefinition(settings, ctx)
  ctx.effect(() => ctx.tools.register(definition), 'file-context-subagent: tool')

  // 子代理侧展开：它自己那条消息里的路径清单，在它的 pre-step 里变成正文。
  ctx.on('agent/pre-step', async ({ messages, signal }, next) => {
    // 总是先委派给下游，再只替换 messages：直接返回会短路整条链
    // （其它插件的改写、宿主的运行时上下文注入全部失效）。
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    // signal 取自 payload，不从 ctx 上读 —— Cordis 里访问未 inject 的属性会抛错。
    const expanded = await expandMarked(decision.messages, ctx, settings, signal)
    if (expanded === decision.messages) return decision
    // 展开 decision 而不是重建对象：`startsRequestSeries` 之类的字段必须保留。
    return { ...decision, messages: expanded }
  })
}
