/**
 * 子代理侧的展开：把提示词里的路径清单换成真实文件内容。
 *
 * ## 为什么在子代理的 pre-step 里做
 *
 * 父侧只写路径（父会话日志因此不带文件正文）；子代理启动后，它自己的
 * 第一步会经过 `agent/pre-step`，在那里读文件并把标记块整块替换成正文。
 * 展开结果作为子代理的 `user/message` 落库，符合「模型可见即已记录」。
 *
 * ## 幂等是结构性的
 *
 * 替换后标记消失、正文留下。所以历史里的旧消息再也不会命中标记，
 * 不需要任何状态记录，也不会重复读文件。
 *
 * ## 失败不`throw`
 *
 * 任何一个文件读失败都不能让整轮请求崩掉：读不到的退回「未被包含」清单，
 * 其余照常内联。模型因此知道少了哪个，而不是整个任务失败。
 *
 * @module dsh-file-context-subagent/expand
 */

import { compose, decodeBytes, SKIP } from './format.js'
import { FILES_CLOSE, FILES_OPEN } from './prompt.js'

/**
 * 从一段文本里找出标记块。
 * @param text - 消息正文。
 * @returns 标记块的位置与内部清单；没有标记时返回 undefined。
 */
export function findBlock(text) {
  if (typeof text !== 'string') return undefined
  const start = text.indexOf(FILES_OPEN)
  if (start === -1) return undefined
  const end = text.indexOf(FILES_CLOSE, start + FILES_OPEN.length)
  // 只有开始标记没有结束标记时不动手：宁可让清单原样留着，也不要吃掉半条消息。
  if (end === -1) return undefined
  const inner = text.slice(start + FILES_OPEN.length, end)
  return {
    start,
    end: end + FILES_CLOSE.length,
    paths: parsePaths(inner),
  }
}

/**
 * 从标记块内部解析出路径列表。
 *
 * 只认缩进两格的 `  <path>` 行，且跳过说明性英文句子 —— 这样
 * 「这些路径被拒绝、不会包含」那一段里的路径不会被误当成待展开项。
 * @param inner - 两块标记之间的原始文本。
 * @returns 路径数组。
 */
export function parsePaths(inner) {
  const paths = []
  let inRejected = false
  for (const line of String(inner).split('\n')) {
    if (line.includes('will NOT be included')) {
      inRejected = true
      continue
    }
    if (inRejected) continue
    const match = /^\s{2}(\S.*)$/.exec(line)
    if (match === null) continue
    paths.push(match[1].trim())
  }
  return paths
}

/**
 * 读一个路径并解码。
 * @param ctx - 提供 `fs` 的上下文。
 * @param path - 文件路径。
 * @param signal - 取消信号。
 * @returns 交给 {@link compose} 的一项。
 */
async function readOne(ctx, path, signal) {
  let target
  try {
    target = await ctx.fs.resolve(path, { signal })
  } catch {
    return { name: path, bytes: 0, skip: SKIP.NOT_FOUND }
  }
  let info
  try {
    info = await ctx.fs.stat(target, signal)
  } catch {
    return { name: path, bytes: 0, skip: SKIP.UNREADABLE }
  }
  if (info === undefined) return { name: path, bytes: 0, skip: SKIP.NOT_FOUND }
  if (info.type !== 'file') return { name: path, bytes: 0, skip: SKIP.NOT_FILE }
  let text
  try {
    text = await ctx.fs.readText(target, signal)
  } catch {
    return { name: path, bytes: 0, skip: SKIP.UNREADABLE }
  }
  const decoded = decodeBytes(new TextEncoder().encode(text))
  if (decoded.skip !== undefined) return { name: path, bytes: 0, skip: decoded.skip }
  return { name: path, bytes: new TextEncoder().encode(decoded.text).length, text: decoded.text }
}

/**
 * 把一条消息里的标记块展开成正文。
 * @param message - 一条消息。
 * @param ctx - 提供 `fs` 的上下文。
 * @param settings - 上限设置。
 * @param signal - 取消信号。
 * @returns 新消息，或原消息（没有标记时）。
 */
async function expandMessage(message, ctx, settings, signal) {
  const content = Array.isArray(message?.content) ? message.content : []
  let changed = false
  const next = []
  for (const block of content) {
    if (block?.type !== 'text' || typeof block.text !== 'string') {
      next.push(block)
      continue
    }
    const found = findBlock(block.text)
    if (found === undefined) {
      next.push(block)
      continue
    }
    const results = []
    for (const path of found.paths) {
      results.push(await readOne(ctx, path, signal))
    }
    const composed = compose({
      files: results,
      maxTotalBytes: settings.maxTotalBytes,
      maxFileBytes: settings.maxFileBytes,
    })
    const before = block.text.slice(0, found.start)
    // 正文为空（全部不可用）时也要给出说明，否则子代理会以为自己拿到了空文件。
    const body = composed.text === ''
      ? '(no attached file could be included; see the rejection list above)'
      : composed.text
    const after = block.text.slice(found.end)
    changed = true
    next.push({ ...block, text: before + body + after })
  }
  return changed ? { ...message, content: next } : message
}

/**
 * 把一批消息里的标记块展开。
 *
 * 只处理带标记的文本块，其余消息与块原样通过 —— 本插件不碰任何
 * 它没写进去的内容。
 *
 * @param messages - 本步被认领的消息。
 * @param ctx - 提供 `fs` 的上下文。
 * @param settings - 上限设置。
 * @param signal - 本步的取消信号，取自 `agent/pre-step` 的 payload。
 * @returns 改写后的消息数组；无变化时返回原数组（调用方可据此跳过重建）。
 */
export async function expandMarked(messages, ctx, settings, signal) {
  const list = Array.isArray(messages) ? messages : []
  const out = []
  let changed = false
  for (const message of list) {
    const expanded = await expandMessage(message, ctx, settings, signal)
    if (expanded !== message) changed = true
    out.push(expanded)
  }
  return changed ? out : list
}
