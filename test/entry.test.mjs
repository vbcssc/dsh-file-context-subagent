/**
 * 插件入口契约：模块必须能加载，且 `apply` 必须真的把工具注册进去。
 *
 * 这个文件存在的理由是一段真实的失败：早先版本在 `apply` 里 catch 住所有异常、
 * 只写一条日志，于是「`@deepseek-ai/dsh-tools` 解析不到」变成了**工具静默未注册**。
 * 排查时看到 stderr 干净、进程 exit 0，误判成装配成功，而模型那边根本没有这个工具。
 *
 * 所以这里断言的是「注册发生了」，不是「apply 没抛」。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply, inject, name } from '../src/index.js'
import { validateArgs } from '../src/tool.js'

test('模块可加载且声明正确', () => {
  assert.equal(name, 'file-context-subagent')
  // three services, all declarative: `apply` 直接用 ctx.tools / ctx.subagents / ctx.fs。
  // 漏掉 fs 的后果很安静——路径登记全部失败，工具却报告成功。
  assert.deepEqual([...inject], ['tools', 'subagents', 'fs'])
})

/**
 * 搭一个最小 ctx，记录 tools.register 是否被调用。
 *
 * apply 用插件级 `inject` 声明 tools/subagents，所以 ctx 本身就要提供它们；
 * `ctx.inject(names, cb)` 只用于 `fs` 门控，这里立刻回放。
 */
function harness() {
  const registered = []
  const listeners = []
  const ctx = {
    tools: {
      register: (definition) => {
        registered.push(definition)
        return () => {}
      },
    },
    on: (event, handler) => {
      listeners.push({ event, handler })
      return () => {}
    },
    effect: (fn) => {
      fn()
      return () => {}
    },
    subagents: {},
    get: () => undefined,
    inject: (_names, callback) => { callback({ ...ctx, fs: {} }) },
  }
  return { ctx, registered, listeners }
}

test('apply 真的注册了工具（不是只记日志）', () => {
  const h = harness()
  apply(h.ctx, {})
  assert.equal(h.registered.length, 1, 'apply 必须调用 tools.register')
  const definition = h.registered[0]
  assert.equal(definition.name, 'subagent_with_files')
  assert.equal(typeof definition.execute, 'function')
  assert.equal(typeof definition.output.render, 'function')
})

test('注册的定义是完整的手写对象，不依赖 defineTool', () => {
  const h = harness()
  apply(h.ctx, {})
  const definition = h.registered[0]
  // 这几项正是 ToolDefinition 的必填字段；缺任何一个都会在运行时出问题。
  assert.equal(typeof definition.description, 'string')
  assert.ok(definition.description.length > 100, 'description 要够长，模型才分得清何时用它')
  assert.equal(definition.parameters.type, 'object')
  assert.deepEqual(definition.parameters.required, ['description', 'prompt'])
  assert.equal(definition.output.schema.type, 'object')
})

test('注册了 agent/pre-step 监听（子代理侧展开的前提）', () => {
  const h = harness()
  apply(h.ctx, {})
  assert.ok(h.listeners.some(item => item.event === 'agent/pre-step'))
})

test('配置非法时抛出（不静默用默认值）', () => {
  const h = harness()
  assert.throws(() => apply(h.ctx, { maxTotalBytes: 0 }), /maxTotalBytes/)
  assert.throws(() => apply(h.ctx, { maxTotalBytes: 10, maxFileBytes: 20 }), /must not exceed/)
})

test('配置非法时不会注册出半成品工具', () => {
  const h = harness()
  assert.throws(() => apply(h.ctx, { maxTotalBytes: -1 }))
  assert.equal(h.registered.length, 0, '校验失败不该留下已注册的工具')
})

test('参数校验：required 缺失给出明确违规', () => {
  assert.deepEqual(validateArgs({ description: 'x', prompt: 'y' }), [])
  assert.match(validateArgs({ prompt: 'y' }).join(';'), /description/)
  assert.match(validateArgs({ description: 'x' }).join(';'), /prompt/)
  assert.match(validateArgs({ description: '', prompt: 'y' }).join(';'), /not be empty/)
})

test('参数校验：files 必须是字符串数组', () => {
  assert.deepEqual(validateArgs({ description: 'x', prompt: 'y', files: ['a', 'b'] }), [])
  assert.match(validateArgs({ description: 'x', prompt: 'y', files: 'a' }).join(';'), /must be an array/)
  assert.match(validateArgs({ description: 'x', prompt: 'y', files: [1] }).join(';'), /must be a string/)
})

test('参数校验：拒绝非对象输入', () => {
  assert.match(validateArgs(null).join(';'), /must be an object/)
  assert.match(validateArgs([]).join(';'), /must be an object/)
})
