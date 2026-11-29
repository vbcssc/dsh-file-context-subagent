/**
 * 插件入口契约：模块必须能加载，`apply` 缺依赖时不得拖垮宿主。
 *
 * 这几条看似琐碎，但都是「错了就整台机器起不来」的失败模式：
 * 静态 import `@deepseek-ai/dsh-tools` 会让本模块在对不齐依赖的安装里直接
 * 解析失败；`apply` 抛错会让宿主启动中止。两种都不该发生。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { inject, name } from '../src/index.js'

test('模块可加载且声明正确', () => {
  assert.equal(name, 'file-context-subagent')
  assert.deepEqual([...inject], ['tools'])
})

test('dsh-tools 解析不到时 apply 记日志但不抛（宿主照常启动）', async () => {
  const { apply } = await import('../src/index.js')
  const logs = []
  const ctx = { logger: { error: (message) => logs.push(message) }, inject: () => {} }
  // 测试环境里 @deepseek-ai/dsh-tools 必然解析不到，正好等价于「装错了」。
  await assert.doesNotReject(() => apply(ctx, {}))
  assert.equal(logs.length, 1, '必须留下一条可排查的日志')
  assert.match(logs[0], /cannot resolve @deepseek-ai\/dsh-tools/)
  assert.match(logs[0], /profile bundle/, '报错要说清怎么修')
})

test('连 logger 都不可用时也不抛', async () => {
  const { apply } = await import('../src/index.js')
  // 极端环境：ctx 上没有 logger。
  await assert.doesNotReject(() => apply({ inject: () => {} }, {}))
})

test('调试开关打开时把异常抛出来（便于排查）', async () => {
  const { apply } = await import('../src/index.js')
  const previous = process.env.DSH_FILE_CONTEXT_SUBAGENT_DEBUG
  process.env.DSH_FILE_CONTEXT_SUBAGENT_DEBUG = '1'
  try {
    await assert.rejects(
      () => apply({ logger: { error: () => {} }, inject: () => {} }, {}),
      /cannot resolve/,
    )
  } finally {
    if (previous === undefined) delete process.env.DSH_FILE_CONTEXT_SUBAGENT_DEBUG
    else process.env.DSH_FILE_CONTEXT_SUBAGENT_DEBUG = previous
  }
})
