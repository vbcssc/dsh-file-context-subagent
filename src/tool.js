/**
 * 工具参数与执行体：与 `defineTool` 解耦的纯逻辑。
 *
 * ## 为什么要把 execute 抽出来
 *
 * `defineTool` 来自 `@deepseek-ai/dsh-tools`，只在宿主运行时里能解析。
 * 如果执行逻辑写在 `index.js` 里直接调 `defineTool`，那这段逻辑就
 * 只能在真实 dsh 里跑，单测要么跳过它、要么伪造整个宿主 —— 前者等于没测，
 * 后者测的是假的。
 *
 * 所以这里只保留**纯的**部分：参数校验、路径登记、提示词拼装、启动子代理。
 * `defineTool` 那层壳留在 `index.js`，它只做 schema 声明与转发。
 *
 * @module dsh-file-context-subagent/tool
 */

import { SKIP } from './format.js'
import { buildPrompt } from './prompt.js'

/**
 * 把模型给的路径列表逐条校验并登记（**不读内容**）。
 *
 * 只做 `resolve` + `stat`：这两步足够判断「这个路径能不能读」，
 * 而真正的读取留给子代理侧，以免正文进入父会话。
 *
 * @param ctx - 提供 `fs` 的上下文。
 * @param exec - 当前工具执行（取 signal）。
 * @param paths - 模型给出的路径列表。
 * @returns 交给 {@link buildPrompt} 的登记项。
 */
export async function planAttachments(ctx, exec, paths) {
  const entries = []
  for (const raw of Array.isArray(paths) ? paths : []) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      entries.push({ path: String(raw), skip: SKIP.NOT_FOUND })
      continue
    }
    let target
    try {
      target = await ctx.fs.resolve(raw, { signal: exec.signal })
    } catch {
      entries.push({ path: raw, skip: SKIP.NOT_FOUND })
      continue
    }
    let info
    try {
      info = await ctx.fs.stat(target, exec.signal)
    } catch {
      entries.push({ path: raw, skip: SKIP.UNREADABLE })
      continue
    }
    if (info === undefined) {
      entries.push({ path: raw, skip: SKIP.NOT_FOUND })
      continue
    }
    if (info.type !== 'file') {
      entries.push({ path: raw, skip: SKIP.NOT_FILE })
      continue
    }
    entries.push({ path: raw })
  }
  return entries
}

/**
 * 执行一次「带文件的子代理启动」。
 *
 * @param ctx - 提供 `fs` 与 `subagents` 的上下文。
 * @param exec - 当前工具执行（取 agent 与 signal）。
 * @param args - 模型给的参数。
 * @param settings - 已解析的插件配置。
 * @returns 工具输出。
 */
export async function runWithFiles(ctx, exec, args, settings) {
  const parent = exec.agent
  if (!parent) {
    throw new Error('subagent_with_files requires a calling agent (exec.agent was undefined)')
  }
  const entries = await planAttachments(ctx, exec, args.files)
  const composed = buildPrompt(args.prompt, entries)

  const request = {
    ...args.cwd === undefined ? {} : { cwd: args.cwd },
    prompt: [{ type: 'text', text: composed.text }],
    parent,
  }
  const started = await ctx.subagents.startActivation({
    provider: settings.provider,
    label: args.description,
    request,
    signal: exec.signal,
    delivery: 'parent',
  })
  return {
    kind: 'activation',
    subagentId: started.childId,
    attached: composed.attached,
    skipped: composed.skipped,
  }
}

/** 工具的参数 JSON Schema（与 `defineTool` 的声明分开维护，便于测试对照）。 */
export const PARAMETERS = {
  files: {
    type: 'array',
    items: { type: 'string' },
    description: 'Paths of files to load into the child\'s opening prompt, in the order they should appear. Absolute paths, or relative to the calling agent\'s working directory.',
  },
  description: {
    type: 'string',
    required: true,
    description: 'A short (3-5 word) description of the delegated task, for display.',
  },
  prompt: {
    type: 'string',
    required: true,
    description: 'The task for the subagent. It starts fresh with no access to this conversation; write everything it needs. The attached file contents are placed after this text.',
  },
  cwd: {
    type: 'string',
    description: 'Initial child working directory. Relative paths use your current directory; omitted inherits it. Later directory changes in either agent are independent.',
  },
}

/** 工具描述。写清「什么时候该用」而不只是「它做什么」。 */
export const DESCRIPTION = 'Start an independently managed subagent and immediately return its id, optionally loading a list of files into its opening prompt. '
  + 'Pass `files` with the paths of files the child needs at the start of its work; their contents are injected into the child\'s first message so it does not have to explore or re-read them. '
  + 'Use this instead of `subagent` when you already know which files are relevant and re-reading them one by one would waste the child\'s turns. '
  + 'Each file must be a regular UTF-8 text file; files over the per-file limit, binaries and unreadable paths are named in a "not included" list rather than truncated. '
  + 'Relative paths resolve against the calling agent\'s working directory.'
