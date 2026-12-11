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
  const promptBlocks = [{ type: 'text', text: composed.text }]
  const cwdPart = args.cwd === undefined ? {} : { cwd: args.cwd }

  const started = await startActivation(ctx, {
    provider: settings.provider,
    label: args.description,
    ...buildActivationSpec(parent, promptBlocks, cwdPart),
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

/**
 * 按两种 `startActivation` 形状同时提供 parent 与 prompt。
 *
 * ## 为什么要有这个函数
 *
 * dsh 的这个 API 在版本间换过形状，而**源码树比已安装运行时新**：
 *
 * - 运行时 0.2.2-rc.5（`app.asar` 里的实际代码）读**扁平**字段：
 *   `spec.parent.id`、`spec.maxDepth`、`spec.prompt`。
 * - 更新的源码树读**嵌套**字段：`spec.request.parent`、`spec.request.maxDepth`。
 *
 * 只按源码树写会在旧运行时上炸成 `Cannot read properties of undefined
 * (reading 'id')` —— 因为 `spec.parent` 是 undefined。反过来只按旧版写，
 * 在新运行时上同样炸。
 *
 * 所以两套字段都填：各版本只读自己认识的那一组，多出来的字段被忽略。
 * 这比「探测版本」简单，也避免读到版本号才发现不兼容。
 *
 * @param parent - 调用方代理，两个版本都用于授权。
 * @param prompt - 初始提示词内容块。
 * @param cwdPart - 可选的 cwd 片段。
 * @returns 展开到 activation spec 上的字段。
 */
function buildActivationSpec(parent, prompt, cwdPart) {
  const nested = { parent, prompt, ...cwdPart }
  return {
    // 旧版（0.2.2-rc.5 运行时）：扁平字段。
    parent,
    prompt,
    ...cwdPart,
    // 新版源码树：嵌套 request。
    request: nested,
  }
}

/**
 * 启动子代理，并把失败包装成可排查的错误。
 *
 * 为什么包装：内部错误常常只有一句「Cannot read properties of undefined」，
 * 看不出是后端缺失、父代理不是活的、还是 provider 不可用。这里补上后端名、
 * 关键字段状态与堆栈。
 *
 * @param ctx - 提供 `subagents` 的上下文。
 * @param spec - 启动规格。
 * @returns 启动结果。
 */
async function startActivation(ctx, spec) {
  try {
    return await ctx.subagents.startActivation(spec)
  } catch (error) {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    const probe = 'provider=' + String(spec.provider)
      + ' hasParent=' + (spec.parent !== undefined)
      + ' parentId=' + String(spec.parent?.id)
      + ' hasSubagents=' + (ctx.subagents !== undefined)
    throw new Error(
      'subagent_with_files failed to start subagent (' + probe + '): ' + detail,
    )
  }
}

/**
 * 工具的 arguments JSON Schema（标准 JSON Schema）。
 *
 * 这里写的是**最终**传给模型的 schema，不是 `defineTool` 的简写形式。
 * 原因见 {@link buildDefinition}：本插件不依赖 `@deepseek-ai/dsh-tools`，
 * 所以也不经过它的 schema 转换。
 */
export const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    files: {
      type: 'array',
      items: { type: 'string' },
      description: 'Paths of files to load into the child\'s opening prompt, in the order they should appear. Absolute paths, or relative to the calling agent\'s working directory.',
    },
    description: {
      type: 'string',
      description: 'A short (3-5 word) description of the delegated task, for display.',
    },
    prompt: {
      type: 'string',
      description: 'The task for the subagent. It starts fresh with no access to this conversation; write everything it needs. The attached file contents are placed after this text.',
    },
    cwd: {
      type: 'string',
      description: 'Initial child working directory. Relative paths use your current directory; omitted inherits it. Later directory changes in either agent are independent.',
    },
  },
  required: ['description', 'prompt'],
}

/** 工具描述。写清「什么时候该用」而不只是「它做什么」。 */
export const DESCRIPTION = 'Start an independently managed subagent and immediately return its id, optionally loading a list of files into its opening prompt. '
  + 'Pass `files` with the paths of files the child needs at the start of its work; their contents are injected into the child\'s first message so it does not have to explore or re-read them. '
  + 'Use this instead of `subagent` when you already know which files are relevant and re-reading them one by one would waste the child\'s turns. '
  + 'Each file must be a regular UTF-8 text file; files over the per-file limit, binaries and unreadable paths are named in a "not included" list rather than truncated. '
  + 'Relative paths resolve against the calling agent\'s working directory.'

/** 工具输出的 JSON Schema。 */
export const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', const: 'activation' },
    subagentId: { type: 'string' },
    attached: { type: 'integer' },
    skipped: { type: 'integer' },
  },
  required: ['kind', 'subagentId', 'attached', 'skipped'],
}

/**
 * 校验模型给的参数。
 *
 * 手写而不是借 `defineTool` 的 `validateJsonSchemaValue`：本插件刻意不依赖
 * `@deepseek-ai/dsh-tools`（理由见 {@link buildDefinition}），而模型参数是
 * 外部输入，该验的还得验。只验这个 schema 实际用到的规则，不做通用校验器。
 *
 * @param args - 模型给的原始参数。
 * @returns 违规说明；空数组表示通过。
 */
export function validateArgs(args) {
  const violations = []
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return ['arguments must be an object']
  }
  for (const key of ['description', 'prompt']) {
    if (typeof args[key] !== 'string') violations.push(`${key} must be a string`)
    else if (args[key].trim() === '') violations.push(`${key} must not be empty`)
  }
  if (args.files !== undefined) {
    if (!Array.isArray(args.files)) violations.push('files must be an array')
    else if (args.files.some(item => typeof item !== 'string')) {
      violations.push('every files entry must be a string')
    }
  }
  if (args.cwd !== undefined && typeof args.cwd !== 'string') {
    violations.push('cwd must be a string')
  }
  return violations
}

/**
 * 构造工具的完整定义。
 *
 * ## 为什么不用 `defineTool`
 *
 * `defineTool` 来自 `@deepseek-ai/dsh-tools`。独立目录的插件**不共享 dsh 的
 * `node_modules`**，所以这个 import 在真实装配里解析不到 —— 实测本机
 * `node -e "import('@deepseek-ai/dsh-tools')"` 从插件目录就是
 * `ERR_MODULE_NOT_FOUND`，而 dsh 进程里 `apply` 只把错误记进日志、工具根本没注册。
 *
 * `ToolDefinition` 本身是普通对象（`name`/`description`/`parameters`/`output`/
 * `execute`），`defineTool` 只是把它规范化。手写这份定义换来零外部依赖：
 * 任何 profile 都能装，不依赖 loader 的解析行为。
 *
 * 代价：参数校验要自己写（见 {@link validateArgs}）。
 *
 * @param settings - 已解析的插件配置。
 * @param ctx - 提供 `fs` 与 `subagents` 的上下文。
 * @returns 可直接交给 `ctx.tools.register` 的定义。
 */
export function buildDefinition(settings, ctx) {
  return {
    name: settings.toolName,
    description: DESCRIPTION,
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{
        type: 'text',
        text: 'started subagent ' + value.subagentId
          + ' with ' + value.attached + ' file(s) attached'
          + (value.skipped > 0 ? ', ' + value.skipped + ' not included' : ''),
      }],
    },
    isConcurrencySafe: () => true,
    // 校验放在最前面：模型漏传 required 字段时要得到一句明确报错，
    // 而不是拿 undefined 一路走到启动子代理才炸。
    async execute(args, exec) {
      const violations = validateArgs(args)
      if (violations.length > 0) {
        throw new Error(settings.toolName + ': invalid arguments: ' + violations.join('; '))
      }
      return runWithFiles(ctx, exec, args, settings)
    },
  }
}

