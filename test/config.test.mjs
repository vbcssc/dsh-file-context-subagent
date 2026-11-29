/**
 * config.js 的测试：配置错误必须大声失败，不能静默退回默认值。
 *
 * 静默退回的后果很具体：部署时把 maxFileBytes 写大了，文件会被悄悄排除，
 * 而模型和用户都不会收到任何报错。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_TOTAL_BYTES, resolve } from '../src/config.js'

test('空配置给出默认值', () => {
  const settings = resolve(undefined)
  assert.equal(settings.provider, 'spawn')
  assert.equal(settings.toolName, 'subagent_with_files')
  assert.equal(settings.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES)
  assert.equal(settings.maxFileBytes, DEFAULT_MAX_FILE_BYTES)
})

test('尊重显式配置', () => {
  const settings = resolve({
    provider: 'acp',
    toolName: 'delegate_with_files',
    maxTotalBytes: 2000,
    maxFileBytes: 1000,
  })
  assert.equal(settings.provider, 'acp')
  assert.equal(settings.toolName, 'delegate_with_files')
  assert.equal(settings.maxTotalBytes, 2000)
  assert.equal(settings.maxFileBytes, 1000)
})

test('非正数或非整数上限直接报错', () => {
  assert.throws(() => resolve({ maxTotalBytes: 0 }), /maxTotalBytes/)
  assert.throws(() => resolve({ maxTotalBytes: -1 }), /maxTotalBytes/)
  assert.throws(() => resolve({ maxTotalBytes: 1.5 }), /maxTotalBytes/)
  assert.throws(() => resolve({ maxFileBytes: 0 }), /maxFileBytes/)
})

test('单文件上限大于总量上限时报错（否则任何文件都装不进去）', () => {
  assert.throws(
    () => resolve({ maxTotalBytes: 100, maxFileBytes: 200 }),
    /must not exceed/,
  )
})

test('等于上限是允许的边界', () => {
  const settings = resolve({ maxTotalBytes: 100, maxFileBytes: 100 })
  assert.equal(settings.maxTotalBytes, 100)
  assert.equal(settings.maxFileBytes, 100)
})
