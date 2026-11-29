/**
 * expand.js 的测试：用真实临时文件驱动，验证展开确实发生、失败不毁整轮、幂等。
 *
 * 用真文件而不是全假 ctx，是因为这里要验的正是「路径 → 字节 → 正文」
 * 这条真实链路；全假的话连 resolve/stat 的调用顺序都测不到。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { expandMarked, findBlock } from '../src/expand.js'
import { buildPrompt } from '../src/prompt.js'

const dirs = []

/** 建一个临时工作目录，测试结束统一清理。 */
async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fcs-'))
  dirs.push(dir)
  return dir
}

after(async () => {
  await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/**
 * 造一个只实现本插件用到的那几个方法的假 fs。
 * 用真实 fs/promises 读盘，所以路径、字节、编码都是真的。
 */
function fakeFs() {
  return {
    async resolve(requestedPath) {
      return { targetKey: requestedPath, displayPath: requestedPath }
    },
    async stat(target) {
      try {
        const handle = await import('node:fs/promises')
        const stats = await handle.stat(target.targetKey)
        if (stats.isDirectory()) return { version: 'v1', type: 'directory' }
        if (!stats.isFile()) return { version: 'v1', type: 'other' }
        return { version: 'v1', type: 'file', size: stats.size }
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

const SETTINGS = { maxTotalBytes: 1024 * 1024, maxFileBytes: 512 * 1024 }

/** 一条带标记的文本消息。 */
function messageWith(text) {
  return { role: 'user', id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}

test('把标记块换成真实文件内容', async () => {
  const dir = await workspace()
  const file = join(dir, 'a.c')
  await writeFile(file, 'int main(void) { return 0; }\n', 'utf8')

  const built = buildPrompt('审阅这个文件', [{ path: file }])
  const messages = [messageWith(built.text)]
  const out = await expandMarked(messages, { fs: fakeFs() }, SETTINGS)

  assert.notEqual(out, messages, '应当产生新数组')
  const text = out[0].content[0].text
  // 标记消失，正文留下。
  assert.equal(findBlock(text), undefined)
  assert.ok(text.includes('int main(void)'), '文件内容必须真的进来了')
  assert.ok(text.includes('=== FILE 1/1'), '要有边界标记')
  // 任务正文保留在最前面。
  assert.ok(text.startsWith('审阅这个文件'))
})

test('幂等：展开后的消息再跑一次不变', async () => {
  const dir = await workspace()
  const file = join(dir, 'b.txt')
  await writeFile(file, 'hello\n', 'utf8')

  const built = buildPrompt('任务', [{ path: file }])
  const first = await expandMarked([messageWith(built.text)], { fs: fakeFs() }, SETTINGS)
  const second = await expandMarked(first, { fs: fakeFs() }, SETTINGS)
  // 没有标记了，第二次应当原样返回同一个数组。
  assert.equal(second, first)
})

test('文件在展开时已消失，退回说明而不是让整轮失败', async () => {
  const dir = await workspace()
  const file = join(dir, 'gone.txt')
  await writeFile(file, 'x', 'utf8')
  const built = buildPrompt('任务', [{ path: file }])
  await rm(file)

  const out = await expandMarked([messageWith(built.text)], { fs: fakeFs() }, SETTINGS)
  const text = out[0].content[0].text
  // 不能抛错；要给出明确说明，让子代理知道自己没拿到文件。
  assert.ok(text.includes('no attached file could be included'))
  assert.equal(findBlock(text), undefined, '标记仍要被清掉，否则下一步还会重试')
})

test('目录路径不被当成可读文件', async () => {
  const dir = await workspace()
  const sub = join(dir, 'sub')
  await mkdir(sub)
  const built = buildPrompt('任务', [{ path: sub }])

  const out = await expandMarked([messageWith(built.text)], { fs: fakeFs() }, SETTINGS)
  const text = out[0].content[0].text
  assert.ok(text.includes('no attached file could be included'))
})

test('二进制文件被排除并点名，正文里不留其字节', async () => {
  const dir = await workspace()
  const file = join(dir, 'blob.bin')
  await writeFile(file, Buffer.from([0, 1, 2, 3, 4]))

  const built = buildPrompt('任务', [{ path: file }])
  const out = await expandMarked([messageWith(built.text)], { fs: fakeFs() }, SETTINGS)
  const text = out[0].content[0].text
  assert.ok(text.includes('no attached file could be included'))
  assert.ok(!text.includes('\u0000'), '正文不能含 NUL')
})

test('多个文件中一个不可用，其余照常内联', async () => {
  const dir = await workspace()
  const good = join(dir, 'good.txt')
  const bad = join(dir, 'bad.bin')
  await writeFile(good, 'good content\n', 'utf8')
  await writeFile(bad, Buffer.from([0, 0, 0]))

  const built = buildPrompt('任务', [{ path: good }, { path: bad }])
  const out = await expandMarked([messageWith(built.text)], { fs: fakeFs() }, SETTINGS)
  const text = out[0].content[0].text
  assert.ok(text.includes('good content'), '可用的文件要被内联')
  assert.ok(text.includes('未被包含'), '不可用的要被点名')
  assert.ok(text.includes('bad.bin'))
})

test('不碰没有标记的消息', async () => {
  const messages = [
    { role: 'user', id: 'm1', content: [{ type: 'text', text: '普通消息' }] },
    { role: 'assistant', id: 'm2', content: [{ type: 'text', text: '回复' }] },
  ]
  const out = await expandMarked(messages, { fs: fakeFs() }, SETTINGS)
  assert.equal(out, messages, '无标记时应原样返回同一个数组')
})

test('非文本块原样通过', async () => {
  const dir = await workspace()
  const file = join(dir, 'c.txt')
  await writeFile(file, 'abc\n', 'utf8')
  const built = buildPrompt('任务', [{ path: file }])
  const messages = [{
    role: 'user',
    id: 'm1',
    content: [
      { type: 'text', text: built.text },
      { type: 'image', attachment: { attachmentId: 'sha:x', name: 'p.png', bytes: 10 } },
    ],
  }]
  const out = await expandMarked(messages, { fs: fakeFs() }, SETTINGS)
  assert.equal(out[0].content[1].type, 'image', '图片块不能被本插件碰')
})
