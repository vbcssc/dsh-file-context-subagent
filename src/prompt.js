/**
 * 拼装子代理的开场提示词：任务正文 + 一条「待展开文件」标记。
 *
 * ## 标记为什么长这样
 *
 * 内容不在父侧读，所以父侧只留一张**清单**；子代理侧看到清单后把标记整块
 * 换成正文。标记必须是：
 * - **机器可识别**：`expand.js` 靠固定前后缀定位并整块替换。
 * - **对模型不误导**：在人读到它时，它明说自己将被替换，且列出文件名，
 *   不会让人以为「这就是全部材料」。
 * - **不可能撞上正常文本**：用一串不可能出现在代码里的字符作边界。
 *
 * 标记是整个方案唯一的隐式协议，所以前后缀各只定义一次（本文件的导出常量），
 * 拼装与展开都引用它们 —— 两处各写一份字符串，早晚会漂移。
 *
 * @module dsh-file-context-subagent/prompt
 */

/** 待展开文件清单的开始标记。 */
export const FILES_OPEN = '<<<DSH_FILE_CONTEXT_BEGIN>>>'

/** 待展开文件清单的结束标记。 */
export const FILES_CLOSE = '<<<DSH_FILE_CONTEXT_END>>>'

/**
 * 拼装提示词。
 *
 * 没有可用文件时返回原任务、且**不带标记** —— 空标记会让展开逻辑
 * 每次都要处理一个无意义的分支，也会让模型看到一段无内容的噪音。
 *
 * @param task - 调用方写的任务正文。
 * @param entries - 路径登记结果：`{ path }` 表示待展开，`{ path, skip }` 表示已判定不可用。
 * @returns `{ text, attached, skipped }`：`attached` 是待展开数量。
 */
export function buildPrompt(task, entries) {
  const text = typeof task === 'string' ? task : ''
  const list = Array.isArray(entries) ? entries : []
  const readable = list.filter(entry => entry?.skip === undefined)
  const skipped = list.filter(entry => entry?.skip !== undefined)

  if (readable.length === 0 && skipped.length === 0) {
    return { text, attached: 0, skipped: 0 }
  }

  const lines = []
  lines.push('')
  lines.push('')
  lines.push(FILES_OPEN)
  if (readable.length > 0) {
    lines.push('The caller attached ' + readable.length + ' file(s) for you to read at the start of this task.')
    lines.push('Their contents are filled in below before you begin; you do not need to open them yourself.')
    lines.push('Paths, in the order they appear:')
    for (const entry of readable) lines.push('  ' + entry.path)
  }
  if (skipped.length > 0) {
    lines.push('')
    lines.push('These paths were rejected and will NOT be included, so do not assume you have them:')
    for (const entry of skipped) lines.push('  ' + entry.path + '  (' + skipReason(entry.skip) + ')')
  }
  lines.push(FILES_CLOSE)

  return {
    text: text + lines.join('\n'),
    attached: readable.length,
    skipped: skipped.length,
  }
}

/**
 * 跳过原因转英文短语。
 *
 * 用英文是因为这段文字进的是模型提示词，而本插件的提示词正文统一英文
 * （与 dsh 自带工具的描述一致），避免中英混排。
 * @param reason - 稳定码。
 * @returns 一句短语。
 */
function skipReason(reason) {
  if (reason === 'not-found') return 'not found'
  if (reason === 'not-file') return 'not a regular file'
  if (reason === 'unreadable') return 'unreadable'
  if (reason === 'binary') return 'binary or not UTF-8'
  if (reason === 'empty') return 'empty'
  if (reason === 'too-large') return 'over the size limit'
  return 'unavailable'
}
