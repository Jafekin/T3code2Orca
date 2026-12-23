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
  运行时两个应用都要开着，可以在同一台机器上，也可以在两台。
</p>

## 安装

需要 Node.js 22.13 或更新版本。支持 macOS、Linux、Windows，其中 Windows [还没有实机验证](#数据与边界)。本机登录 T3 Code 要用到 `t3` 命令，没有的话在它的欢迎页点 Add to PATH。

```sh
npm install -g t3code2orca
```

不想全局安装时，把下面命令里的 `t3code2orca` 换成 `npx t3code2orca` 即可。

T3 Code 照常打开；Orca 打开桌面版，或运行 `orca serve`（Linux 上是 `orca-ide serve`）。然后看一遍计划，这一步什么都不会改：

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
| 只处理一个项目 | 加 `-p myapp` |
| 只要最近 7 天用过的对话 | 加 `--since 7d` |
| 在脚本里用：不询问，输出 JSON | 加 `--yes --json` |

退出码 0 表示都做完了，1 表示出错或有改动没成功，重跑同一条命令会补上剩下的。全部选项见 `t3code2orca --help`。

## 迁移什么

| T3 Code | Orca |
| --- | --- |
| 项目 | 项目（Git 仓库或文件夹） |
| 未完成的线程 | 聊天标签页 |
| 已完成（settled）的线程 | 项目的 Session History |
| 线程的 worktree | 侧栏里的同一个 worktree，以线程标题命名 |
| 线程的置顶和 GitHub PR | 该 worktree 的置顶和 PR（仅当它只属于这一个线程） |
| Scratch 里的线程 | 名为 “T3 Scratch” 的文件夹项目 |

不迁移：设置、登录状态和密钥、定时任务、项目脚本、归档状态。

迁过去的标签页先静置着，你发出第一条消息，agent 才会接上对话、开始消耗额度。

### 对话怎么过去

计划里每个对话后面的括号写明用的是哪种方式。

| 方式 | 何时使用，保留什么 |
| --- | --- |
| **same session** | 两个应用都能打开 agent 自己的会话文件：Claude、Codex 等。<br>保留全部上下文，包括工具调用 |
| **copied session** | T3 Code 的 Antigravity 对话。T3 Code 把它们放在私有目录，所以复制一份给 Orca。<br>同样保留全部上下文 |
| **messages only** | 其他情况：另一台机器、Orca 不能续聊的 agent、T3 Code 自带导入够不到的旧对话。<br>只保留双方说的话，不含工具调用和附件 |

“messages only” 的对话到 Orca 后由 Claude 或 Codex 续聊（`--text-agent` 可指定）；到 T3 Code 后以受监督模式（approval-required）运行，需要时可自行放开。

## 同步规则

- **新项目、新对话**：出现在另一边。Orca 会列出机器上所有 agent 的历史对话，所以默认只取最近 30 天，用 `--since` 调整。
- **标题、置顶、PR**：哪边改了就同步到另一边。两边都改了标题时以 T3 Code 为准，用 `--prefer` 调整。
- **新增内容**：副本会跟随原对话更新，直到有人在副本里继续聊。之后两边各自保留，不会互相覆盖。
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

只通过两个应用自己的接口写入，从不直接改它们的数据库，也不连接其他任何服务。除此之外只新建这些文件：

- `~/.claude/projects`、`~/.codex/sessions`：“messages only” 对话的新会话文件
- `~/.gemini/antigravity-cli`：Antigravity 对话的副本，不含登录凭据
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
