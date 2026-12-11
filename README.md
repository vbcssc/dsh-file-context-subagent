# dsh-file-context-subagent

给 [DeepSeek Harness](https://github.com/deepseek-ai)（下称 dsh）用的独立插件：**启动子代理时顺手传一批文件路径，那些文件的内容会自动进入子代理的开场提示词**，让它一开始就拿到需要探索的材料，不必自己逐个去读。

## 它解决什么问题

dsh 自带的 `subagent` 工具只接受一段 `prompt` 文本。当你已经知道「这个任务需要看 `a.c`、`b.h`、`build.log`」时，子代理启动后仍要自己 `read` 每个文件：

- 每个文件一次工具往返，几个文件就把子代理的轮次预算吃掉一截；
- 它可能只读了一部分，或者读错文件；
- 你明知道它需要什么，却没法直接交给它。

本插件多给一个 `files` 参数，把这些路径对应文件的内容一次性送进它的开场消息。

## 怎么用

模型侧看到的是一个新工具 `subagent_with_files`：

```json
{
  "files": ["src/main.c", "src/util.h", "build/output.log"],
  "description": "review c sources",
  "prompt": "审阅这三个文件，找出内存泄漏与不一致之处。"
}
```

子代理收到的开场消息里，任务正文之后紧跟一段按文件分节的正文：

```text
<<< 以下 2 个文件由调用方一次性附带，内容已内联在下方，作为一个整体阅读 >>>

=== FILE 1/2 · main.c · 412 bytes · 18 lines ===
#include <stdio.h>
int main(void) { return 0; }
=== END FILE 1/2 ===

=== FILE 2/2 · util.h · 96 bytes · 4 lines ===
#pragma once
int add(int a, int b);
=== END FILE 2/2 ===

<<< 以上 2 个文件结束 >>>
```

每个文件带序号、文件名、字节数、行数：子代理靠它区分边界、引用「第 2 个文件的第 3 行」。

你也可以直接对自己说「用 subagent_with_files 起一个子代理，带上这几个文件」。模型会自己决定怎么填参数。

## 关键设计：内容不进父会话

这是本插件与「父侧读完拼进去」的唯一实质差别，也是它存在的理由。

**父侧只写路径清单。** 工具参数会完整落进父会话的日志。如果把文件正文直接拼进 `prompt`，几个大文件就能把父会话的上下文吃掉 —— 而父代理根本不需要看这些内容。

**正文由子代理侧展开。** 子代理启动后，它自己的第一步会经过 `agent/pre-step`；插件在那里读文件，把路径清单整块替换成真实内容。展开结果作为子代理的 `user/message` 落库，符合 dsh 的「模型可见即已记录」不变量。

**幂等是结构性的。** 替换后标记消失、正文留下，所以历史消息再也不会命中标记，不需要任何状态记录，也不会重复读文件。

```
父代理                     子代理
  │  files: [a.c, b.h]
  │  prompt = 任务 + 路径清单   ← 日志里只有路径
  ├──────────────────────────►│
  │                    pre-step 展开
  │                    prompt = 任务 + 文件正文  ← 日志里有内容
```

## 四条取舍

**一、子代理必须与父代理同机。**
路径在子代理侧读取，前提是它读得到。内置后端（`spawn` / `fork`）同机同工作目录，成立。跨机后端（`acp`、`codex` 等）**不成立** —— 那些子代理跑在另一台机器上，路径不存在。默认后端是 `spawn`；改成跨机后端时本插件的核心价值会失效。

**二、超限的文件整份排除，绝不截断。**
把大文件截一半喂给子代理，它会基于「看起来完整」的正文下结论 —— 这比没有文件更坏。默认限额：单文件 1 MiB，单次合计 4 MiB。超限的文件会出现在「未被包含」清单里。

**三、二进制与非法 UTF-8 不内联。**
判定靠内容（NUL 探测 + 严格 UTF-8 解码），不靠扩展名 —— `.log`、`.dat` 可以是任意字节。正文里混进 NUL 会让模型读到一段被截断的假文件。

**四、被排除的文件必须点名。**
子代理没有别的方式知道「少看了一个文件」。它拿到的正文如果静默缺了一项，会以为自己看到了全部。所以拒绝清单和正文一样重要 —— 展开失败时也一定会给出说明。

## 安装

独立插件以 profile bundle 形式安装。profile 目录是 `~/.dsh/profiles/<profile>/`。

### 桌面版 / CLI（装法相同）

改 profile 的 `package.json` **两处**，然后 `pnpm install`：

```json
{
  "dependencies": {
    "dsh-file-context-subagent": "link:D:/docker_and_big_models/开源仓库-分析区/dsh-file-context-subagent"
  },
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "dsh-file-context-subagent"
      ]
    }
  }
}
```

然后在 profile 目录跑 `pnpm install`，重启 DSH。

**两处缺一不可**：

- `dependencies` 负责「装得到」—— 少了它，启动时按包名解析不到这个包。
- `dsh.profile.bundles` 负责「被应用」—— 少了它，包声明的 `cordis.patch.yml` 层不会被插入，插件等于没装。

不要手改 profile 顶层的 `cordis.patch.yml`：那是 app 自己维护的层，插件通过自己包里的 `cordis.patch.yml` 参与装配。

**`link:` 必须指向包的当前位置。** 指到旧路径会让 profile 加载一个失效链接，表现为插件静默不出现。

### 装完怎么确认生效

重启后，问模型「你现在有哪些 subagent 相关工具」，应当能看到 `subagent_with_files`。没有的话看 DSH 日志里的 `[file-context-subagent]` 行 —— 最常见的原因是 `@deepseek-ai/dsh-tools` 解析不到，日志会直接说明。

## 配置

插件接受可选配置（写在自己的 `cordis.patch.yml` 的 `config:` 下）：

```yaml
- insert:
    - id: file-context-subagent
      name: 'dsh-file-context-subagent'
      config:
        provider: spawn
        toolName: subagent_with_files
        maxTotalBytes: 4194304
        maxFileBytes: 1048576
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `provider` | `spawn` | 用哪个子代理后端。改成跨机后端会让文件读取失效。 |
| `toolName` | `subagent_with_files` | 模型看到的工具名。 |
| `maxTotalBytes` | 4 MiB | 单次内联合计上限。 |
| `maxFileBytes` | 1 MiB | 单文件上限。必须 ≤ `maxTotalBytes`。 |

配置写错会**大声失败**（抛错并在日志里说明），不会静默退回默认值 —— 部署时把上限写错却没人发现，会让文件被悄悄排除。

## 与其他插件的关系

**与官方 `subagent` 工具并存。** 本插件注册的是**另一个工具名**，不覆盖官方的。模型按需选择：知道要哪些文件时用 `subagent_with_files`，否则用 `subagent`。

**`agent/pre-step` 是瀑布流，本插件遵守两条规则**：总是调用 `next()`（不短路下游），展开 `decision` 而不是重建对象（保留 `startsRequestSeries` 等字段）。所以它和别的在 `pre-step` 改写消息的插件能叠加。

**只处理带自己标记的文本块。** 标记是 `<<<DSH_FILE_CONTEXT_BEGIN>>>`/`<<<DSH_FILE_CONTEXT_END>>>`，不可能出现在正常代码里。其它消息、图片块一律不碰。

## 开发

```sh
pnpm test    # node --test，全部离线，不需要 dsh 运行
```

源码结构：

| 文件 | 作用 |
|---|---|
| `src/format.js` | 纯函数：分节正文、预算判定、字节解码与二进制判定 |
| `src/prompt.js` | 拼装提示词与标记常量（标记的唯一权威） |
| `src/expand.js` | 子代理侧展开：解析标记、读文件、整块替换 |
| `src/tool.js` | 工具执行体：路径登记（不读内容）与子代理启动 |
| `src/config.js` | 配置解析与校验 |
| `src/index.js` | 插件入口：注册工具、挂 `pre-step` |

**不依赖 `@deepseek-ai/*`**：工具定义是手写的普通对象，不经过 `defineTool`。独立目录的插件从**自己的**目录解析 import，不共享 dsh 的 `node_modules`——实测从插件目录跑 `import('@deepseek-ai/dsh-tools')` 直接 `ERR_MODULE_NOT_FOUND`，而在 dsh 进程里那会变成「工具静默未注册」，界面上毫无报错。手写定义换来零外部依赖，任何 profile 都能装。

**兼容 `startActivation` 的两种参数形状**：dsh 这个 API 在版本间换过。运行时读扁平字段（`spec.parent`、`spec.prompt`），更新的源码树读嵌套（`spec.request.parent`）。只写一种会在另一种上炸成 `Cannot read properties of undefined (reading 'id')`。所以两套字段都填，各版本只读自己认识的那组——见 `src/tool.js` 的 `buildActivationSpec`。

测试覆盖 57 项：格式与预算（`format.test.mjs`）、标记协议闭环（`prompt.test.mjs`）、用真实临时文件的展开（`expand.test.mjs`）、配置校验（`config.test.mjs`）、执行体端到端（`e2e.test.mjs`）、挂载契约（`mount.test.mjs`）、入口与工具定义（`entry.test.mjs`）。

其中最重要的两条断言是：

- **内容不进父会话**：`e2e.test.mjs` 直接断言父侧发出的 `prompt` 里不含文件正文。
- **两侧缝得上**：把父侧实际发出的提示词交给子代理侧展开逻辑，断言能补全成带内容的正文。这两处格式若各自漂移，测试会失败而不是静默不加载。

### 实机验证记录

除了单元测试，这个插件在真实 dsh 里跑过三层（headless profile + `--patch` overlay，不改 profile）：

| 层 | 结果 | 证据 |
|---|---|---|
| 静态接线 | 通过 | `--dump-config` 含 `file-context-subagent` 行 |
| 装配 | 通过 | stderr 无 `did not activate` |
| 工具可调用 | 通过 | `tool_call.tool = subagent_with_files`，`status: completed` |
| 内容注入 | 通过 | 返回 `1 file(s) attached`；子代理回答「我没有调用任何工具，以上完全来自你内联给出的 sample.txt」 |

这一步抓到两个只看代码发现不了的问题：`ctx.fs` 漏声明导致路径全部判不存在（工具却报告成功），以及上面那个 `startActivation` 参数形状差异。

## 已知限制

- **跨机子代理后端不工作**。`acp`/`codex` 等跑在另一台机器上，读不到父代理这边的路径。默认的 `spawn` 没有这个问题。
- **大文件被排除，子代理看不到**。它会收到「未被包含」清单，但不会因此主动告诉你「我需要这个文件」。
- **只读文本文件**。图片请用 dsh 自带的图片通道（那条路会把图片真正编码进请求）。
- **父侧不做内容预检**。为了不让正文进父会话，父侧只 `stat` 不 `read`，所以「是不是二进制」要等子代理展开时才知道。这个代价是刻意的。
- **子代理侧展开发生在它的第一步**，如果 invocation 在展开前就被取消，文件不会被读取（也不会留下半截状态）。

## License

MIT
