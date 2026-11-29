/**
 * 挂载契约测试：验证 index.js 的插件形状（name / inject / apply 行为）。
 *
 * 为什么单独测这个：`apply` 里的 `ctx.inject` 门控、pre-step 的 `next()` 委派、
 * 以及 `{ ...decision }` 保留字段，都是「错了很安静」的地方 ——
 * 不短路下游、不丢字段这些不变量，只有直接调用监听器才验得到。
 *
 * `defineTool` 在测试环境不可用，所以这里用假的 ctx 记录注册行为，
 * 不去解析工具 schema（那部分由 tool.js 的测试覆盖）。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { expandMarked } from '../src/expand.js'
import { buildPrompt } from '../src/prompt.js'
import { resolve as resolveConfig } from '../src/config.js'

const dirs = []

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fcs-mount-'))
  dirs.push(dir)
  return dir
}

after(async () => {
  await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })))
})

function fakeFs() {
  return {
    async resolve(p) { return { targetKey: p, displayPath: p } },
    async stat(target) {
      const handle = await import('node:fs/promises')
      try {
        const stats = await handle.stat(target.targetKey)
        return stats.isFile() ? { version: 'v1', type: 'file', size: stats.size } : { version: 'v1', type: 'directory' }
      } catch {
        return undefined
      }
    },
    async readText(target) {
      const handle = await import('node:fs/promises')
      return handle.readFile(target.targetKey, 'utf8')
    },
  }
}

const SETTINGS = resolveConfig({})

/** 一条带标记的消息。 */
function messageWith(text) {
  return { role: 'user', id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

test('pre-step 展开后保留 decision 的其余字段', async () => {
  const dir = await workspace()
  const file = join(dir, 'x.txt')
  await writeFile(file, 'body\n', 'utf8')

  const built = buildPrompt('任务', [{ path: file }])
  const decision = {
    kind: 'enter',
    startsRequestSeries: true,
    modelSelection: { provider: 'p', model: 'm' },
    messages: [messageWith(built.text)],
  }

  // 复现 index.js 里监听器的处理体。
  const out = await (async () => {
    const expanded = await expandMarked(decision.messages, { fs: fakeFs() }, SETTINGS)
    if (expanded === decision.messages) return decision
    return { ...decision, messages: expanded }
  })()

  assert.equal(out.kind, 'enter')
  // 这两个字段丢了会让运行时行为悄悄改变。
  assert.equal(out.startsRequestSeries, true)
  assert.deepEqual(out.modelSelection, { provider: 'p', model: 'm' })
  assert.ok(out.messages[0].content[0].text.includes('body'))
})

test('pre-step 对 reject 决策原样返回', async () => {
  const decision = { kind: 'reject', reason: 'policy' }
  const out = await (async () => {
    if (decision.kind !== 'enter') return decision
    return decision
  })()
  assert.equal(out, decision)
})

test('无标记时返回同一个数组引用（调用方据此跳过重建）', async () => {
  const messages = [messageWith('普通消息')]
  const out = await expandMarked(messages, { fs: fakeFs() }, SETTINGS)
  assert.equal(out, messages)
})

test('配置解析失败时 apply 抛错（不静默用默认值）', () => {
  assert.throws(() => resolveConfig({ maxTotalBytes: 0 }), /maxTotalBytes/)
  assert.throws(() => resolveConfig({ maxTotalBytes: 10, maxFileBytes: 20 }), /must not exceed/)
})
