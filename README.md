<img src="assets/icon.svg" width="64" height="64" alt="">

# t3code2orca

在 [T3 Code](https://t3.codes) 和 [Orca](https://github.com/stablyai/orca) 之间双向迁移、持续同步项目和 agent 对话。支持 Windows、macOS、Linux，两个应用也可以在不同的机器上。

```sh
t3code2orca to-orca          # 迁移：T3 Code → Orca
t3code2orca to-t3            # 迁移：Orca → T3 Code
t3code2orca sync --watch     # 双向同步，一直运行
```

每条命令都先列出要做的改动，确认后才执行。重复运行不会产生重复内容。

## 安装

需要 Node.js 22.13 或更新版本。

```sh
npm install
npm run build
npm link
```

## 使用

先启动两个应用：T3 Code 照常打开；Orca 打开桌面版，或运行 `orca serve`（Linux 上是 `orca-ide serve`）。

```sh
t3code2orca status                      # 两边各有什么、已关联多少
t3code2orca to-orca --dry-run           # 只看计划
t3code2orca to-orca -p myapp            # 只迁移一个项目
t3code2orca to-t3 --since 7d            # 只要最近 7 天的对话
t3code2orca sync --watch --yes          # 不再询问，每 60 秒同步一次
```

全部选项见 `t3code2orca --help`。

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

聊天标签页是静置创建的，发出第一条消息之前不会启动 agent，也不消耗额度。

### 对话怎么过去

计划里每个对话后面的括号写明用的是哪种方式。

| 方式 | 何时使用 | 保留什么 |
| --- | --- | --- |
| **same session** | 两个应用都能打开 agent 自己的会话文件：Claude、Codex 等 | 全部上下文，包括工具调用 |
| **copied session** | T3 Code 的 Antigravity 对话。T3 Code 把它们放在私有目录，所以复制一份到 `~/.gemini/antigravity-cli` | 全部上下文，包括工具调用 |
| **messages only** | 其他情况：另一台机器、Orca 不能续聊的 agent、T3 Code 自带导入够不到的旧对话 | 双方说的话；不含工具调用和附件 |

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

## 注意

- **不要在两个应用里同时跑同一个共享会话。** Codex 不锁会话，同时写入会让内容分叉。
- **界面可能比 agent 知道的少。** 共享会话在一边继续后，另一边的界面不一定显示新增的几轮，但 agent 续聊时读的是完整会话。
- **Orca 用它自己的登录。** 在 Orca 里续聊前，要在那台机器上登录相应的 agent。
- **两个应用更新很快。** 本工具用的是它们自己的客户端接口，不是公开 API。已在 Linux 上验证 T3 Code 0.1.17 和 Orca 1.4.318；Windows 和 macOS 部分按两个应用的源码实现，还没有实机验证，第一次使用请先加 `--dry-run`。T3 Code 协议版本不符时会直接停止，不做改动。

## 它动了哪些东西

只通过两个应用自己的接口写入，从不直接改它们的数据库。除此之外只新建文件：

- `~/.claude/projects`、`~/.codex/sessions`：“messages only” 对话的新会话文件
- `~/.gemini/antigravity-cli`：Antigravity 对话的副本，不含登录凭据
- 自己的状态目录：关联记录，以及远程 T3 Code 的登录令牌（仅本用户可读）

| 系统 | 状态目录 |
| --- | --- |
| Linux | `~/.local/state/t3code2orca` |
| macOS | `~/Library/Application Support/t3code2orca` |
| Windows | `%LOCALAPPDATA%\t3code2orca` |

本机登录 T3 Code 和 Orca 用的临时凭据在每次运行结束时撤销。

## 开发

```sh
node src/cli.ts status     # 直接运行源码
npm run check              # 类型检查
npm test                   # 单元测试，三个系统通用
```

端到端测试在一个空的主目录里启动真实的 T3 Code 和 Orca，agent 用替身代替，不碰你的数据（仅 Linux）：

```sh
T3_BIN=~/.local/bin/t3 ORCA_BIN=/opt/orca-server/bin/orca-ide npm run test:e2e
```

每个测试文件各起一套，约占 1 GB 内存，同时最多跑两个。再设置 `CLAUDE_BIN` 和 `CODEX_BIN`，会用真实的 CLI 对着本地假 API 续聊，确认写出的会话文件有效。

| 位置 | 内容 |
| --- | --- |
| `src/plan.ts` | 比较两边、决定改什么。纯函数，规则都在这里 |
| `src/apply.ts` | 执行计划 |
| `src/t3/`、`src/orca/` | 两个应用的连接和接口 |
| `src/sessions/` | 读写 agent 的会话文件 |
