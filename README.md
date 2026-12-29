<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/Jafekin/T3code2Orca/main/assets/readme/hero-phone.webp">
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Jafekin/T3code2Orca/main/assets/readme/hero-dark.webp">
    <img src="https://raw.githubusercontent.com/Jafekin/T3code2Orca/main/assets/readme/hero-light.webp" width="100%" alt="T3code2Orca：在一边开的头，到另一边接着聊。左半边是 T3 Code，右半边是 Orca，两边列着同样的三段对话">
  </picture>
</p>

<p align="center">
  <a href="#安装"><b>安装</b></a> ·
  <a href="#迁移什么">迁移什么</a> ·
  <a href="#同步规则">同步规则</a> ·
  <a href="#两个应用在不同机器上">两台机器</a> ·
  <a href="#数据与边界">边界</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/t3code2orca"><img src="https://img.shields.io/npm/v/t3code2orca?label=npm&labelColor=1f1f23&color=5b5b64" alt="npm 版本"></a>
  <a href="https://github.com/Jafekin/T3code2Orca/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/Jafekin/T3code2Orca/ci.yml?branch=main&label=CI&labelColor=1f1f23" alt="CI 状态"></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A5%2022.13-5b5b64?labelColor=1f1f23" alt="Node.js 22.13 或更新版本">
  <img src="https://img.shields.io/badge/T3%20Code-0.1.17%20%E5%B7%B2%E9%AA%8C%E8%AF%81-5b5b64?labelColor=1f1f23" alt="已用 T3 Code 0.1.17 验证">
  <img src="https://img.shields.io/badge/Orca-1.4.318%20%E5%B7%B2%E9%AA%8C%E8%AF%81-5b5b64?labelColor=1f1f23" alt="已用 Orca 1.4.318 验证">
</p>

<h3 align="center">在 <a href="https://t3.codes">T3 Code</a> 和 <a href="https://github.com/stablyai/orca">Orca</a> 之间双向迁移、持续同步项目和 agent 对话的命令行工具。</h3>

<p align="center">
  两个应用自己也能翻出本机的历史对话，但标题、worktree、置顶和 PR 不会跟过去，之后也不会同步。<br>
  日常迁移和同步时，两个应用都要开着。要把每轮对话和工具记录写进 Orca，见下方的原生历史迁移。
</p>

## 安装

需要 Node.js 22.13 或更新版本。支持 macOS、Linux、Windows，其中 Windows [还没有实机验证](#数据与边界)。本机登录 T3 Code 要用到 `t3` 命令，没有的话在它的欢迎页点 Add to PATH。

```sh
npm install -g t3code2orca
```

不想全局安装时，把下面命令里的 `t3code2orca` 换成 `npx t3code2orca` 即可。

常规模式下，打开 T3 Code 和 Orca 桌面版。Orca 也可以运行 `orca serve`（Linux 上是 `orca-ide serve`）。先预览计划。

```sh
t3code2orca to-orca --dry-run
```

## 效果

<p align="center">
  <picture>
    <source media="(max-width: 600px)" srcset="https://raw.githubusercontent.com/Jafekin/T3code2Orca/main/assets/readme/both-phone.webp">
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/Jafekin/T3code2Orca/main/assets/readme/both-dark.webp">
    <img src="https://raw.githubusercontent.com/Jafekin/T3code2Orca/main/assets/readme/both-light.webp" width="100%" alt="同一段对话「修复登录超时」：左边是 T3 Code 里原来的线程，右边是迁到 Orca 后的聊天标签页，消息相同，还列出了读文件、改文件和跑命令的记录">
  </picture>
</p>

<p align="center"><sub>两边都是真实界面，对话是演示数据。右边由下面这条命令迁过去。</sub></p>

运行 `t3code2orca to-orca -p shop-web`，先列出计划，按 `y` 才执行：

```text
T3 Code laptop 0.1.17, http://127.0.0.1:3773   Orca laptop 1.4.318, /home/me/.config/orca

shop-web
  → Orca    add project /home/me/code/shop-web
  → Orca    open chat "修复登录超时" (Claude, same session)
  → Orca    open chat "给订单列表加分页" (Codex, same session)
  → Orca    open chat "设计缓存方案" (Antigravity, copied session)
  → Orca    open chat "退款流程" (Claude, same session)

Apply 5 changes? [y/N] y
```

再跑一遍只会得到 `Nothing to do.`，不会产生重复内容。

## 用法

| 想做什么 | 命令 |
| --- | --- |
| 从 T3 Code 迁到 Orca | `t3code2orca to-orca` |
| 从 Orca 迁到 T3 Code | `t3code2orca to-t3` |
| 两边一直保持一致，每 60 秒一次 | `t3code2orca sync --watch --yes` |
| 看两边各有什么、已关联多少 | `t3code2orca status` |
| 逐条核对已迁移的原生历史 | `t3code2orca status --verbose` |
| 迁移原生历史，保留多次 harness 切换 | `t3code2orca to-orca --native-history`（先退出 Orca） |
| 只处理一个项目 | 加 `-p myapp` |
| 只要最近 7 天用过的对话 | 加 `--since 7d` |
| 在脚本里用：不询问，输出 JSON | 加 `--yes --json` |

迁移命令退出码为 0 表示计划内的改动都已完成，跳过的原因可在 `skipped` 里查看。退出码为 1 表示出错或有改动未完成。排除原因后可用原命令重试。全部选项见 `t3code2orca --help`。

## 迁移什么

| T3 Code | Orca |
| --- | --- |
| 项目 | 项目（Git 仓库或文件夹） |
| 未完成的线程 | 聊天标签页 |
| 已完成（settled）的线程 | 项目的 Session History |
| 侧聊与普通分叉（原生历史模式） | 直接父对话、已知的来源轮次、继承历史的分隔位置和侧聊标记。侧聊可在主对话右边打开 |
| 线程的 worktree | 侧栏里的同一个 worktree，以线程标题命名 |
| 线程的置顶和 GitHub PR | 该 worktree 的置顶和 PR（仅当它只属于这一个线程） |
| Scratch 里的线程 | 归到同一个 “T3 Scratch” 文件夹项目。每条线程原来的子目录可在详细核验结果中查看 |

不会复制登录配置、密钥文件、定时任务、项目脚本或归档状态。工具输出和会话正文可能含有敏感信息，请妥善保管本地副本。

迁移不会替你发消息。聊天标签页创建后先静置，发出第一条消息时才续聊。

### 原生历史迁移

只用于 **T3 Code → Orca**。本地代码已在 macOS 的 T3 Code 0.1.18 和 Orca 1.4.304 上实测。需要支持 Zstandard 的 Node.js（22.15+、23.8+ 或 24+）。工具会核对已安装的 Orca 写入器，版本不兼容时会在写入前停下，常规模式仍可用。

保持 T3 Code 运行。可以开着 Orca 预览，确认要执行时再完全退出 Orca 桌面版和使用同一数据目录的 `orca serve`。在本仓库运行以下命令，或用已包含这些选项的 `t3code2orca` 代替 `node dist/cli.js`。

```sh
npm run build
node dist/cli.js to-orca --native-history --dry-run --json

# 退出 Orca 后执行
node dist/cli.js to-orca --native-history --yes

# 重开 Orca 后，核对实际显示的内容和当前模型
node dist/cli.js status --verbose
node dist/cli.js status --verbose --json
```

例如一个聊天经历了 **Codex → Pi → Codex**，Orca 里仍然只有一个聊天，在原来的位置显示两次切换。同一个 harness 换账号实例、原生会话、模型或推理强度，也会分段标出。重复的占位 ID 和已经回滚的轮次不计入切换。分支只取分叉时继承的部分。

- 消息按 T3 Code 的可见顺序写入，保留角色和时间。命令、工具结果、补丁、已完成的问答、压缩和中断记录写成历史条目。附件只留名称。不会重放工具，也不把推理过程、密钥请求或交接摘要当成用户消息。
- 续聊使用当前 harness 的原生会话。旧 harness 的历史可以查看，模型实际可用的上下文仍取决于各自保存的会话和交接内容。模型选项被 Orca 拒绝时，结果会注明回退。
- `--open active` 只打开未完成的线程，已完成的聊天留在 Session History。`--open none` 全部收起。已经被用户接手、切换过原生会话或有发送记录的聊天不会被重写。中断后可重试。
- 预览优先只读查询正在运行的 Orca，应用已退出时使用隔离副本。执行时用 Orca 自带的写入器处理临时数据库，核对每个条目的顺序、时间、归属和正文，再检查源版本与目标文件是否仍然一致。成功后才替换历史库。此模式不能和 `--text-only` 或 `sync` 合用。

### 侧聊与分叉

原生迁移会保留直接父对话和根对话。对话多次分叉时，Orca 的来源入口指向上一级。普通分叉的分隔线留在继承内容之后，侧聊只保留 T3 展示的内容，开头标有「T3 侧聊」。标题不加前缀，代理子任务不算侧聊。

T3 记录了来源轮次时，工具在父对话里找到那一轮的最后一条可见消息，同时保存轮次和消息位置。父对话后来继续聊天，分叉点也不随之移动。T3 只记录父对话时会注明「未指定轮次」。父对话还在运行或已被删除时，先保存 T3 关联，等它可迁入后再执行一次 `to-orca --native-history`，即使侧聊没有新消息也会补齐。已在 Orca 续聊的历史仍受保护。

同一工作区里第一次建立关联时，如果两边都已打开且在同一栏，工具会把侧聊按原标签顺序移到主对话右边，多个侧聊共用右栏。`--open none` 不整理布局。后续迁移保留手动分栏和收起状态。Orca 1.4.304 的标签会显示「分支」，聊天内的「T3 侧聊」和下面的命令可以区分侧聊与普通分叉。

```sh
t3code2orca side
# 把下方的编号替换成上面列出的短编号
t3code2orca side 编号
t3code2orca side --arrange --dry-run
t3code2orca side --arrange
```

`side <编号>` 会从历史中打开这两个已有聊天，并选中左右两栏。`side --arrange` 只移动已打开且仍在同一栏的侧聊。两种操作都不发送消息，也不新建模型会话。加 `--json` 可查看 `layout` 和 `visible`，前者表示标签分组，后者表示两个聊天是否同时选中。

### 怎么核对每一轮

`status --verbose` 汇总已匹配的聊天、消息、跨 harness 切换和同一 harness 内的变化。加上 `--json`，在 `audit.details` 里按聊天查看来源目录、实际工作区、分支、PR 和每轮的模型记录。

| 字段 | 含义 |
| --- | --- |
| `runs[].firstMessage`、`lastMessage` | 该轮的第一条和最后一条可见消息，从 1 开始。工具、状态和推理内容不占编号 |
| `runs[].instance`、`session` | 实例和原生会话分别编号，只在该聊天内有效。切回旧会话时沿用原编号，缺失的会话号留空 |
| `switchAfter`、`orcaSwitchAfter` | 在 T3 Code 和 Orca 中各自数到第几条消息后发生跨 harness 切换。例如两边都是 `[2, 4]`，说明切换都在第 2 和第 4 条消息之后 |
| `sameHarnessChanges`、`unmatchedSegments` | 同一 harness 内的分段变化次数，以及位置或标签不符的分段编号 |
| `fork.kind`、`parent`、`root` | `side` 表示侧聊，`fork` 表示普通分叉。父对话和根对话用不同短编号关联 |
| `fork.turn`、`sourceMessage`、`inheritedMessages` | 来源轮次、在父对话中的消息位置、子对话分隔线之前的消息数。未指定来源轮次时 `anchor` 为 `thread` |
| `fork.parentState` | `linked` 已关联，`busy` 父对话仍在运行，`pending` 待迁入，`missing` 当前 T3 列表里没有父对话 |
| `state`、`differences` | 消息正文、角色、时间、切换顺序与位置、分段标签、当前模型、关联关系和历史版本的核验结果。未迁入原生历史的条目标记为 `not-inspected` |
| `orca-only`、`retainedRevision` | T3 已无对应记录时，单独核对 Orca 中保留的聊天和历史版本，不计入两端匹配数 |

命令不会导出消息正文或原生会话 ID。标题和路径仍可能含有私密信息。标签页开关由你在 Orca 里的操作决定，核验不会把它改回默认值。

### 对话怎么过去

计划里每个对话后面的括号写明用的是哪种方式。

| 方式 | 何时使用，保留什么 |
| --- | --- |
| **same session** | 两个应用都能打开 agent 自己的会话文件：Claude、Codex 等。<br>保留全部上下文，包括工具调用 |
| **copied session** | T3 Code 的 Antigravity 对话。T3 Code 把它们放在私有目录，所以复制一份给 Orca。<br>同样保留全部上下文 |
| **native copy in the mapped folder** | 原生历史模式下，用 `--map` 移动目录。Claude 和 Pi 各生成新的会话 ID，保留原文件和消息树 |
| **messages only** | 其他机器、缺少原生会话、常规模式下的跨 harness 聊天等。用文字保留消息和切换位置 |

“messages only” 的对话到 Orca 后由 Claude 或 Codex 续聊（`--text-agent` 可指定）；到 T3 Code 后以受监督模式（approval-required）运行，需要时可自行放开。

常规迁移会给多段对话加上模型和 harness 标签。反向迁移读取 Orca 的整段聊天，识别真实切换标记，避免按多个 CLI 文件重复导入。T3 Code 的文字导入有容量限制，最多 2,000 条、约 900 KiB，单条最多 200,000 个字符。过长时保留开场和最近的内容，迁移结果会提示省略的消息数。

Orca 的 Antigravity 聊天要求 agy 用 Google 账号登录。`~/.gemini/antigravity-cli/settings.json` 不是合法 JSON，或者设置了 `modelProvider` 时，Orca 会当成 API key 模式，拒绝打开（`hostUnsupported`）。这时 Antigravity 对话先放进 Session History，计划的 “Left alone” 里会写明原因，改好文件后再运行一次即可。

## 同步规则

- **新项目、新对话**：出现在另一边。Orca 会列出机器上所有 agent 的历史对话，所以默认只取最近 30 天，用 `--since` 调整。
- **标题、置顶、PR**：哪边改了就同步到另一边。两边都改了标题时以 T3 Code 为准，用 `--prefer` 调整。
- **新增内容**：副本会跟随原对话更新，直到有人在副本里继续聊。之后两边各自保留，不会互相覆盖。
- **原生历史**需要再次执行 `to-orca --native-history` 才会更新。普通同步会保留当前的会话副本和时间线，避免只更新其中一份。若 Orca 已经接手聊天或外部 CLI 写入了新日志，工具会保留已有内容。
- **删除**：不会同步。一边删了，另一边保留，也不会再被加回来。

正在运行的对话会跳过，下一轮再处理。

## 两个应用在不同机器上

在 **Orca 所在的机器**上运行本工具，T3 Code 那边只需能通过网络访问。

```sh
# 在 T3 Code 的机器上生成一次性配对码
t3 auth pairing create

# 在 Orca 的机器上，首次带上配对码，以后不用
t3code2orca sync --t3-url http://nas:3773 --t3-code XXXXXXXXXXXX
```

配对后的令牌会随请求发送，请走 HTTPS、Tailscale 或可信的局域网。

两边克隆了同一个 Git 仓库时会自动对应。其他文件夹用 `--map` 指明：

```sh
t3code2orca sync --t3-url http://nas:3773 --map "/home/me/code=C:\Users\me\code"
```

## 数据与边界

> [!WARNING]
> 不要在两个应用里同时跑同一个共享会话。Codex 不锁会话，同时写入会让内容分叉。

常规模式通过应用接口管理项目和聊天。原生历史模式还会在 Orca 退出后处理历史库。用到的本地目录如下。

- Claude、Codex 和 Pi 的会话目录保存文字副本或迁移目录后的新会话。原始会话文件不改动。
- `~/.gemini/antigravity-cli` 保存 Antigravity 副本。原生历史写入前会逐个比对两份自动生成的日志，将副本里已导入的日志移到同一会话的 `.system_generated/t3code2orca-imported`，避免 Orca 打开聊天时再追加一遍。会话数据库、媒体和 T3 原件保留。内容有变化就停止。
- Orca 数据目录的 `t3code2orca-backup/agent-session-domain.db` 保存最近一次写入前的历史库。超过 64 KiB 的工具结果或补丁在聊天中显示首尾和路径，全文保存在 `t3code2orca-outputs/<SHA-256>.txt`。原生 Codex 旧预览只有在本机原文的字节数和摘要都匹配时才会恢复。
- 更新原生历史时，工具先准备会话副本，在提交历史库前再次核对两端。被替换的副本保存在 `t3code2orca-backup/session-*`。如果文件跨卷而无法直接重命名，会停止更新并尝试恢复原版本。
- 自己的状态目录：关联记录，以及远程 T3 Code 的登录令牌（仅本用户可读）。Linux 在 `~/.local/state/t3code2orca`，macOS 在 `~/Library/Application Support/t3code2orca`，Windows 在 `%LOCALAPPDATA%\t3code2orca`

本机登录两个应用用的临时凭据在每次运行结束时撤销。卸载用 `npm rm -g t3code2orca`，再删掉状态目录；已经迁过去的项目和对话会留着。

已知的限制：

- **Windows 还没有实机验证。** 单元测试在三个系统上都跑，和真实应用的端到端测试已在 Linux 和 macOS 上跑过。
- **应用大改版后可能要等更新。** 本工具用的是它们自己的客户端接口，不是公开 API。T3 Code 协议版本不符时会直接停止，不做改动。
- **界面可能比 agent 知道的少。** 共享会话在一边继续后，另一边的界面不一定显示新增的几轮，但 agent 续聊时读的是完整会话。
- **Orca 用它自己的登录。** 在 Orca 里续聊前，要在那台机器上登录相应的 agent。

## 参与开发

`npm test` 跑单元测试，不需要装任何一个应用。端到端测试会在空的主目录里启动真实的 T3 Code 和 Orca，不碰你的数据，跑法和代码结构见 [贡献说明](.github/CONTRIBUTING.md)。

## 许可

[MIT](LICENSE)。
