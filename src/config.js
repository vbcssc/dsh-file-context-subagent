/**
 * 插件配置的读取与校验。
 *
 * 独立成模块的理由：配置在工具注册与 pre-step 展开两处都要用，
 * 且缺省值必须只有一处权威。判定失败要**大声失败**（抛错），
 * 不能静默退回默认值 —— 部署时写错一个上限会让大文件被悄悄排除。
 *
 * @module dsh-file-context-subagent/config
 */

/** 一次请求里内联合计的默认上限（字节）。 */
export const DEFAULT_MAX_TOTAL_BYTES = 4 * 1024 * 1024

/** 单个文件的默认上限（字节）。 */
export const DEFAULT_MAX_FILE_BYTES = 1024 * 1024

/**
 * 从原始配置解析出有效设置。
 * @param raw - cordis.yml 里给的插件配置，可为空。
 * @returns 归一化后的设置。
 */
export function resolve(raw) {
  const source = raw ?? {}
  const provider = typeof source.provider === 'string' && source.provider !== '' ? source.provider : 'spawn'
  const toolName = typeof source.toolName === 'string' && source.toolName !== ''
    ? source.toolName
    : 'subagent_with_files'

  const maxTotalBytes = raw === undefined || raw === null || source.maxTotalBytes === undefined
    ? DEFAULT_MAX_TOTAL_BYTES
    : source.maxTotalBytes
  const maxFileBytes = raw === undefined || raw === null || source.maxFileBytes === undefined
    ? DEFAULT_MAX_FILE_BYTES
    : source.maxFileBytes

  if (!Number.isSafeInteger(maxTotalBytes) || maxTotalBytes <= 0) {
    throw new Error('file-context-subagent: maxTotalBytes must be a positive safe integer (bytes), got ' + String(maxTotalBytes))
  }
  if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes <= 0) {
    throw new Error('file-context-subagent: maxFileBytes must be a positive safe integer (bytes), got ' + String(maxFileBytes))
  }
  if (maxFileBytes > maxTotalBytes) {
    throw new Error(
      'file-context-subagent: maxFileBytes (' + maxFileBytes + ') must not exceed maxTotalBytes (' + maxTotalBytes
      + '); otherwise no single file can ever fit',
    )
  }

  return { provider, toolName, maxTotalBytes, maxFileBytes }
}
