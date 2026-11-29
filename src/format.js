/**
 * 把一批文件编译成一段可内联进提示词的正文。
 *
 * 这是纯函数模块：不做 IO、不碰 Cordis，因此能在 Node 里直接单测。
 * 判定规则全部集中在这里，宿主侧只负责提供「已读到的字节或失败原因」。
 *
 * 三条不可退让的规则：
 * - **超限的文件整份排除，绝不截断。** 半个文件比没有文件更坏：模型会基于
 *   看起来完整、实际缺失后半段的代码下结论。
 * - **二进制靠内容判定，不靠扩展名。** `.log`、`.dat` 可以是任意字节，
 *   而正文里混进 NUL 会让模型读到一段被截断的假文件。
 * - **被排除的文件必须点名。** 否则模型不知道自己少看了一个文件，
 *   会以为手里就是全部 —— 这类错误没有任何报错提醒。
 *
 * @module dsh-file-context-subagent/format
 */

/** 一个文件为什么没进正文。稳定码，文案由调用方决定。 */
export const SKIP = Object.freeze({
  NOT_FOUND: 'not-found',
  NOT_FILE: 'not-file',
  UNREADABLE: 'unreadable',
  BINARY: 'binary',
  EMPTY: 'empty',
  TOO_LARGE: 'too-large',
})

/** NUL 探测窗口。大文件不值得为「明显是二进制」做完整解码。 */
const SNIFF_BYTES = 8192

/**
 * 只保留文件名的叶子部分。
 *
 * 不把完整绝对路径写进提示词：模型偶尔会把路径当内容复述，而
 * `D:\work\a\b\main.c` 出现在正文里只会制造噪音。
 * @param name - 原始路径或文件名。
 * @returns 叶子文件名；无法解析时回退为原串。
 */
export function displayName(name) {
  if (typeof name !== 'string' || name === '') return '(unnamed)'
  // 同时处理 POSIX 与 Windows 分隔符：子代理可能跑在任一侧。
  const parts = name.split(/[\\/]/).filter(part => part !== '')
  return parts.length === 0 ? name : parts[parts.length - 1]
}

/**
 * 数行数。末尾换行视为终止符，不额外算一行。
 * @param text - 正文。
 * @returns 行数。
 */
export function countLines(text) {
  if (typeof text !== 'string' || text === '') return 0
  let lines = 1
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') lines += 1
  }
  return text.endsWith('\n') ? lines - 1 : lines
}

/**
 * 把原始字节解码成可内联的文本。
 *
 * 严格 UTF-8 解码（`fatal: true`）而不是容忍替换字符：后者会让二进制残片
 * 看起来像「有怪字符的正常文本」，模型会照着怪字符下结论。
 * @param bytes - 原始字节。
 * @returns `{ text }` 或 `{ skip }`。
 */
export function decodeBytes(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(0)
  const limit = Math.min(data.length, SNIFF_BYTES)
  for (let i = 0; i < limit; i += 1) {
    if (data[i] === 0) return { skip: SKIP.BINARY }
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data)
    // 留 BOM 会让正文第一行带不可见字符，模型照抄时会当成内容的一部分。
    return { text: text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text }
  } catch {
    return { skip: SKIP.BINARY }
  }
}

/** 字节数转可读量级。 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

/** 跳过原因转中文说明。 */
export function describeSkip(reason) {
  if (reason === SKIP.NOT_FOUND) return '文件不存在'
  if (reason === SKIP.NOT_FILE) return '不是普通文件'
  if (reason === SKIP.UNREADABLE) return '读取失败'
  if (reason === SKIP.BINARY) return '二进制或非 UTF-8'
  if (reason === SKIP.EMPTY) return '空文件'
  if (reason === SKIP.TOO_LARGE) return '超出上限'
  return '未知原因'
}

/**
 * 把文件列表编译成一段正文。
 *
 * 输入顺序即输出顺序。每项可以是读成功的 `{ text }`，也可以是带
 * `skip` 的失败项 —— 后者不进正文，但会被列进「未包含」清单。
 *
 * @param input - 编译输入。
 * @param input.files - 已读取的文件，按用户/模型给定顺序。
 * @param input.maxTotalBytes - 正文正文合计上限（按 UTF-8 字节计）。
 * @param input.maxFileBytes - 单个文件上限。
 * @returns `{ text, included, skipped, bytes }`；没有任何可用文件时 `text` 为空串。
 */
export function compose(input) {
  const files = Array.isArray(input?.files) ? input.files : []
  const maxTotalBytes = Number.isFinite(input?.maxTotalBytes) ? input.maxTotalBytes : 4 * 1024 * 1024
  const maxFileBytes = Number.isFinite(input?.maxFileBytes) ? input.maxFileBytes : 1024 * 1024

  const encoder = new TextEncoder()
  const included = []
  const skipped = []
  let used = 0

  for (const file of files) {
    const name = displayName(file?.name)
    const declared = Number.isFinite(file?.bytes) ? file.bytes : 0

    if (file?.skip !== undefined) {
      skipped.push({ name, reason: file.skip, bytes: declared })
      continue
    }
    if (typeof file?.text !== 'string') {
      skipped.push({ name, reason: SKIP.UNREADABLE, bytes: declared })
      continue
    }
    if (file.text === '') {
      skipped.push({ name, reason: SKIP.EMPTY, bytes: 0 })
      continue
    }
    const size = encoder.encode(file.text).length
    if (size > maxFileBytes) {
      skipped.push({ name, reason: SKIP.TOO_LARGE, bytes: size })
      continue
    }
    if (used + size > maxTotalBytes) {
      skipped.push({ name, reason: SKIP.TOO_LARGE, bytes: size })
      continue
    }
    used += size
    included.push({ name, text: file.text, bytes: size, lines: countLines(file.text) })
  }

  if (included.length === 0) {
    return { text: '', included, skipped, bytes: 0 }
  }

  const total = included.length
  const lines = []
  lines.push('<<< 以下 ' + total + ' 个文件由调用方一次性附带，内容已内联在下方，作为一个整体阅读 >>>')
  lines.push('')

  included.forEach((file, index) => {
    lines.push(
      '=== FILE ' + (index + 1) + '/' + total + ' · ' + file.name
      + ' · ' + file.bytes + ' bytes · ' + file.lines + ' lines ===',
    )
    lines.push(file.text.endsWith('\n') ? file.text.slice(0, -1) : file.text)
    lines.push('=== END FILE ' + (index + 1) + '/' + total + ' ===')
    lines.push('')
  })

  // 被排除的文件必须点名，否则模型不知道自己少看了东西。
  if (skipped.length > 0) {
    lines.push('<<< 另有 ' + skipped.length + ' 个文件未被包含：')
    for (const item of skipped) {
      lines.push('  - ' + item.name + '（' + describeSkip(item.reason) + '，' + formatBytes(item.bytes) + '）')
    }
    lines.push('>>>')
    lines.push('')
  }

  lines.push('<<< 以上 ' + total + ' 个文件结束 >>>')

  return { text: lines.join('\n'), included, skipped, bytes: used }
}
