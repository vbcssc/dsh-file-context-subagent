/**
 * format.js 的测试：分节正文、预算、二进制判定。
 *
 * 这些断言针对的是「模型会看到什么」，所以每条都写清后果：
 * 截断会让模型基于半个文件下结论、静默排除会让它以为自己看全了。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  SKIP,
  compose,
  countLines,
  decodeBytes,
  describeSkip,
  displayName,
  formatBytes,
} from '../src/format.js'

/** 造 UTF-8 字节。 */
function enc(text) {
  return new TextEncoder().encode(text)
}

test('displayName 只保留叶子名，不把路径写进提示词', () => {
  assert.equal(displayName('D:\\work\\src\\main.c'), 'main.c')
  assert.equal(displayName('/home/me/notes.md'), 'notes.md')
  assert.equal(displayName('plain.txt'), 'plain.txt')
  assert.equal(displayName(''), '(unnamed)')
})

test('countLines 把末尾换行视为终止符而不是新行', () => {
  assert.equal(countLines('a\nb'), 2)
  assert.equal(countLines('a\nb\n'), 2)
  assert.equal(countLines(''), 0)
  assert.equal(countLines('single'), 1)
})

test('decodeBytes 解 UTF-8 并剥掉 BOM', () => {
  assert.deepEqual(decodeBytes(enc('你好')), { text: '你好' })
  assert.deepEqual(decodeBytes(new Uint8Array([0xEF, 0xBB, 0xBF, 0x68, 0x69])), { text: 'hi' })
})

test('decodeBytes 据内容判二进制，不靠扩展名', () => {
  // 有 NUL：明显二进制。
  assert.deepEqual(decodeBytes(new Uint8Array([1, 0, 2])), { skip: SKIP.BINARY })
  // 非法 UTF-8：同样拒绝，而不是留下替换字符假装是文本。
  assert.deepEqual(decodeBytes(new Uint8Array([0x68, 0xFF, 0x69])), { skip: SKIP.BINARY })
})

test('compose 为每个文件产出带序号的边界标记', () => {
  const result = compose({
    files: [
      { name: 'a.c', text: 'int a;\n', bytes: 7 },
      { name: 'b.py', text: 'x = 1\n', bytes: 6 },
    ],
  })
  assert.equal(result.included.length, 2)
  assert.match(result.text, /=== FILE 1\/2 · a\.c · 7 bytes · 1 lines ===/)
  assert.match(result.text, /=== FILE 2\/2 · b\.py · 6 bytes · 1 lines ===/)
  assert.match(result.text, /=== END FILE 2\/2 ===/)
  assert.ok(result.text.includes('int a;'))
})

test('compose 在单文件超限时整份排除，绝不截断', () => {
  const result = compose({
    files: [
      { name: 'small.txt', text: 'ok', bytes: 2 },
      { name: 'huge.log', text: 'y'.repeat(500), bytes: 500 },
    ],
    maxFileBytes: 100,
  })
  assert.equal(result.included.length, 1)
  assert.equal(result.included[0].name, 'small.txt')
  // 关键：超限的那个不能以任何形式出现在正文里 —— 半个文件比没有更坏。
  assert.ok(!result.text.includes('yyyy'))
  assert.equal(result.skipped.length, 1)
  assert.equal(result.skipped[0].reason, SKIP.TOO_LARGE)
})

test('compose 在总量超限时保留先来的整份文件', () => {
  const result = compose({
    files: [
      { name: 'a.txt', text: 'a'.repeat(60), bytes: 60 },
      { name: 'b.txt', text: 'b'.repeat(60), bytes: 60 },
    ],
    maxTotalBytes: 100,
    maxFileBytes: 100,
  })
  assert.equal(result.included.length, 1)
  assert.equal(result.included[0].name, 'a.txt')
  assert.equal(result.skipped[0].reason, SKIP.TOO_LARGE)
})

test('compose 点名被排除的文件，因为模型没有别的方式知道它少了什么', () => {
  const result = compose({
    files: [
      { name: 'ok.txt', text: 'fine', bytes: 4 },
      { name: 'dump.bin', bytes: 99, skip: SKIP.BINARY },
    ],
  })
  assert.match(result.text, /另有 1 个文件未被包含/)
  assert.match(result.text, /dump\.bin（二进制或非 UTF-8/)
})

test('compose 在全部不可用时返回空正文', () => {
  const result = compose({
    files: [{ name: 'x.bin', bytes: 10, skip: SKIP.BINARY }],
  })
  assert.equal(result.text, '')
  assert.equal(result.included.length, 0)
  assert.equal(result.skipped.length, 1)
})

test('compose 空文件不进正文，但会被点名', () => {
  const result = compose({
    files: [{ name: 'empty.txt', text: '', bytes: 0 }],
  })
  assert.equal(result.text, '')
  assert.equal(result.skipped[0].reason, SKIP.EMPTY)
})

test('compose 容忍缺失的选项与坏输入', () => {
  assert.equal(compose(undefined).text, '')
  assert.equal(compose({ files: undefined }).text, '')
  assert.equal(compose({ files: [null] }).text, '')
})

test('describeSkip 与 formatBytes 覆盖所有已知码', () => {
  for (const reason of Object.values(SKIP)) {
    assert.equal(typeof describeSkip(reason), 'string')
    assert.ok(describeSkip(reason).length > 0)
  }
  assert.equal(formatBytes(512), '512 B')
  assert.equal(formatBytes(2048), '2.0 KB')
  assert.equal(formatBytes(3 * 1024 * 1024), '3.0 MB')
})
