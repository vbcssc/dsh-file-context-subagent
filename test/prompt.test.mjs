/**
 * 协议闭环测试：buildPrompt 写进去的标记，必须能被 findBlock/parsePaths 原样解析回来。
 *
 * 这条链是整个方案唯一隐式契约：写与读分处两个文件、两个进程阶段
 * （父侧拼装、子代理侧展开）。任何一侧单独改格式都会让文件静默不加载，
 * 所以这里直接对接两者，而不是各自测各自的字符串。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { FILES_CLOSE, FILES_OPEN, buildPrompt } from '../src/prompt.js'
import { findBlock, parsePaths } from '../src/expand.js'

test('写进去的路径能被原样解析回来', () => {
  const entries = [
    { path: 'src/a.c' },
    { path: 'D:\\work\\b.py' },
    { path: '/home/me/c.md' },
  ]
  const built = buildPrompt('做这件事', entries)
  assert.equal(built.attached, 3)

  const found = findBlock(built.text)
  assert.notEqual(found, undefined)
  assert.deepEqual(found.paths, ['src/a.c', 'D:\\work\\b.py', '/home/me/c.md'])
})

test('被拒绝的路径不会被当成待展开项', () => {
  const entries = [
    { path: 'good.txt' },
    { path: 'gone.txt', skip: 'not-found' },
    { path: 'huge.log', skip: 'too-large' },
  ]
  const built = buildPrompt('任务', entries)
  assert.equal(built.attached, 1)
  assert.equal(built.skipped, 2)

  const found = findBlock(built.text)
  // 关键：拒绝清单里的路径混在同一块标记内，不能被解析成待展开项，
  // 否则展开阶段会去读一个已知不可用的文件，白跑一轮。
  assert.deepEqual(found.paths, ['good.txt'])
})

test('没有文件时不留空标记', () => {
  const built = buildPrompt('只有任务', [])
  assert.equal(built.text, '只有任务')
  assert.equal(built.attached, 0)
  assert.equal(findBlock(built.text), undefined)
})

test('全部被拒绝时仍然留下拒绝清单，让子代理知道少了什么', () => {
  const built = buildPrompt('任务', [{ path: 'x.bin', skip: 'binary' }])
  assert.equal(built.attached, 0)
  assert.equal(built.skipped, 1)
  const found = findBlock(built.text)
  assert.notEqual(found, undefined, '拒绝清单仍要有标记，以便子代理看到')
  assert.deepEqual(found.paths, [])
  assert.match(built.text, /not a regular file|binary/)
})

test('任务正文原样保留，标记追加在后', () => {
  const task = '请审阅这两个文件，找出不一致之处。'
  const built = buildPrompt(task, [{ path: 'a.c' }])
  assert.ok(built.text.startsWith(task))
  assert.ok(built.text.indexOf(FILES_OPEN) > task.length)
})

test('只有开始标记没有结束标记时不处理（不吞半条消息）', () => {
  const broken = '任务\n' + FILES_OPEN + '\n  某个路径'
  assert.equal(findBlock(broken), undefined)
})

test('parsePaths 只认两格缩进的路径行', () => {
  const inner = [
    '',
    'The caller attached 2 file(s) for you to read at the start of this task.',
    'Their contents are filled in below before you begin; you do not need to open them yourself.',
    'Paths, in the order they appear:',
    '  a.c',
    '  b.c',
    '',
  ].join('\n')
  assert.deepEqual(parsePaths(inner), ['a.c', 'b.c'])
})

test('标记常量本身稳定（改动会破坏两侧契约）', () => {
  assert.equal(FILES_OPEN, '<<<DSH_FILE_CONTEXT_BEGIN>>>')
  assert.equal(FILES_CLOSE, '<<<DSH_FILE_CONTEXT_END>>>')
})
