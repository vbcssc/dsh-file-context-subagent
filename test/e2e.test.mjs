/**
 * 端到端：驱动真实的执行体，确认整条链路。
 *
 * 核心不变量是**内容不进父会话**：父侧只把路径写进提示词，文件正文一个字节
 * 都不该出现在 `prompt` 里。那正是选择「子代理侧展开」的理由，也是这个方案
 * 与「父侧读完拼进去」的唯一实质差别 —— 所以断言直接盯这一点。
 *
 * 同时验子代理侧展开能把同一份提示词补全成带内容的正文，证明两侧缝得上。
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { expandMarked } from '../src/expand.js'
import { resolve as resolveConfig } from '../src/config.js'
import { planAttachments, runWithFiles } from '../src/tool.js'

const dirs = []

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-fcs-e2e-'))
  dirs.push(dir)
  return dir
}

after(async () => {
  await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true })))
})

/** 真读盘的最小 fs 替身。 */
function fakeFs() {
  return {
    async resolve(requestedPath) {
      return { targetKey: requestedPath, displayPath: requestedPath }
    },
    async stat(target) {
      const handle = await import('node:fs/promises')
      try {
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

const SETTINGS = resolveConfig({})

/** 搭一个最小的宿主环境，记录启动请求。 */
function harness(options = {}) {
  const started = []
  const ctx = {
    fs: fakeFs(),
    subagents: {
      startActivation: async (spec) => {
        started.push(spec)
        return { childId: 'child-1' }
      },
    },
  }
  const settings = options.config === undefined ? SETTINGS : resolveConfig(options.config)
  return {
    started,
    call: (args, execOverrides = {}) => runWithFiles(ctx, {
      agent: { id: 'parent-1' },
      signal: new AbortController().signal,
      ...execOverrides,
    }, args, settings),
    plan: (paths, execOverrides = {}) => planAttachments(ctx, {
      agent: { id: 'parent-1' },
      signal: new AbortController().signal,
      ...execOverrides,
    }, paths),
  }
}

test('文件内容不进父会话的 prompt —— 只写路径', async () => {
  const dir = await workspace()
  const file = join(dir, 'secret.py')
  await writeFile(file, 'API_KEY = "very-secret-value"\n', 'utf8')

  const h = harness()
  const result = await h.call({ description: 'review', prompt: '看一下', files: [file] })

  assert.equal(result.kind, 'activation')
  assert.equal(result.subagentId, 'child-1')
  assert.equal(result.attached, 1)
  assert.equal(result.skipped, 0)

  const promptText = h.started[0].request.prompt.map(block => block.text).join('\n')
  // 核心断言：正文不能出现在父侧发出的提示词里。
  assert.ok(!promptText.includes('very-secret-value'), '文件内容不该进父会话日志')
  // 但路径必须在，否则子代理无从展开。
  assert.ok(promptText.includes(file), '路径必须写进提示词')
})

test('子代理侧展开能把同一份提示词补成带内容的正文（两侧缝得上）', async () => {
  const dir = await workspace()
  const file = join(dir, 'impl.c')
  await writeFile(file, 'int add(int a, int b) { return a + b; }\n', 'utf8')

  const h = harness()
  await h.call({ description: 'review', prompt: '审阅实现', files: [file] })
  const promptText = h.started[0].request.prompt[0].text

  // 把父侧实际发出的提示词原样交给子代理侧展开逻辑。
  const messages = [{ role: 'user', id: 'm1', content: [{ type: 'text', text: promptText }] }]
  const out = await expandMarked(messages, { fs: fakeFs() }, SETTINGS)
  const expanded = out[0].content[0].text

  assert.ok(expanded.includes('int add(int a, int b)'), '子代理必须拿到真实内容')
  assert.ok(expanded.includes('审阅实现'), '任务正文保留')
  assert.ok(expanded.includes('=== FILE 1/1'), '要有边界标记')
})

test('不存在的路径被点名，且不阻止子代理启动', async () => {
  const h = harness()
  const result = await h.call({
    description: 'review',
    prompt: '任务',
    files: ['/definitely/not/here.txt'],
  })
  assert.equal(result.attached, 0)
  assert.equal(result.skipped, 1)
  const promptText = h.started[0].request.prompt[0].text
  assert.ok(promptText.includes('/definitely/not/here.txt'))
  assert.ok(promptText.includes('not found'), '要说明为什么没包含')
})

test('目录被拒绝为 not-file，而不是当成空文件放过', async () => {
  const dir = await workspace()
  const h = harness()
  const result = await h.call({ description: 'x', prompt: 'y', files: [dir] })
  assert.equal(result.attached, 0)
  assert.equal(result.skipped, 1)
  assert.ok(h.started[0].request.prompt[0].text.includes('not a regular file'))
})

test('没有 files 参数时行为等同普通 subagent', async () => {
  const h = harness()
  const result = await h.call({ description: 'review', prompt: '只有任务' })
  assert.equal(result.attached, 0)
  assert.equal(result.skipped, 0)
  assert.equal(h.started[0].request.prompt[0].text, '只有任务')
})

test('使用配置的后端名启动子代理', async () => {
  const h = harness({ config: { provider: 'acp' } })
  await h.call({ description: 'x', prompt: 'y' })
  assert.equal(h.started[0].provider, 'acp')
})

test('cwd 透传给子代理', async () => {
  const h = harness()
  await h.call({ description: 'x', prompt: 'y', cwd: 'D:/work' })
  assert.equal(h.started[0].request.cwd, 'D:/work')
})

test('label 用 description，便于在子代理目录里辨认', async () => {
  const h = harness()
  await h.call({ description: 'review two files', prompt: 'y' })
  assert.equal(h.started[0].label, 'review two files')
})

test('没有调用方 agent 时报错而不是静默降级', async () => {
  const h = harness()
  await assert.rejects(
    () => h.call({ description: 'x', prompt: 'y' }, { agent: undefined }),
    /requires a calling agent/,
  )
})

test('取消信号会传给子代理启动', async () => {
  const h = harness()
  const controller = new AbortController()
  await h.call({ description: 'x', prompt: 'y' }, { signal: controller.signal })
  assert.equal(h.started[0].signal, controller.signal)
})

test('planAttachments 不读内容（只有 resolve/stat）', async () => {
  const dir = await workspace()
  const file = join(dir, 'a.txt')
  await writeFile(file, 'content', 'utf8')

  let readCalls = 0
  const ctx = {
    fs: {
      async resolve(p) { return { targetKey: p, displayPath: p } },
      async stat() { return { version: 'v1', type: 'file' } },
      async readText() { readCalls += 1; return '' },
    },
  }
  const entries = await planAttachments(ctx, { signal: new AbortController().signal }, [file])
  assert.deepEqual(entries, [{ path: file }])
  // 关键：登记阶段绝不该读文件 —— 读了就意味着正文可能进父会话。
  assert.equal(readCalls, 0)
})
