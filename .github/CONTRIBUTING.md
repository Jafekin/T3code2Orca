# 参与开发

使用本工具只要 Node.js 22.13，开发要 22.18 或更新版本：源码和测试是直接运行的 TypeScript。

```sh
npm install
node src/cli.ts status     # 直接运行源码
npm run check              # 类型检查
npm test                   # 单元测试，三个系统通用
```

## 端到端测试

在一个空的主目录里启动真实的 T3 Code 和 Orca，agent 用替身代替，不碰你的数据，也不消耗额度（Linux、macOS）：

```sh
T3_BIN=~/.local/bin/t3 ORCA_BIN=/opt/orca-server/bin/orca-ide npm run test:e2e
```

Linux 上的 `ORCA_BIN` 来自 [Orca 发布页](https://github.com/stablyai/orca/releases)的 `orca-server-linux-*.tar.gz`；macOS 上指到已安装的 `orca`（如 `/usr/local/bin/orca`）或 `/Applications/Orca.app`。每个测试文件各起一套应用，约占 1 GB 内存，同时最多跑两个。

| 环境变量 | 作用 |
| --- | --- |
| `E2E_TMP` | 临时目录，默认 `/tmp`。`/tmp` 在内存里时指到磁盘上，路径要短 |
| `E2E_KEEP` | 设置后保留临时目录，方便排查 |
| `CLAUDE_BIN`、`CODEX_BIN` | 设置后用真实的 CLI 对着本地假 API 续聊，确认写出的会话文件有效 |

两个应用启动时自己也会运行 agent CLI，看它能做什么。替身（`test/e2e/stand-in.ts`）记下它们问了什么，测试据此判断有没有真的加载对话。

`test/e2e/native.test.ts` 需要 macOS 和已验证的 Orca 1.4.304 写入器。它会比较在线和离线预览，检查重启、外部续聊、重复迁移及版本冲突。环境不匹配时会显示跳过原因。

CI 用哪个版本的应用写在 [ci.yml](workflows/ci.yml) 里，手动触发时可以临时换。换掉默认版本时，README 顶部的徽章一起改。

## 代码结构

| 位置 | 内容 |
| --- | --- |
| `src/plan.ts` | 比较两边、决定改什么。纯函数，规则都在这里 |
| `src/apply.ts` | 执行计划 |
| `src/audit.ts` | 从两个应用回读聊天，按消息和切换顺序核对 |
| `src/t3/history.ts`、`src/orca/timeline.ts` | 解析轮次、继承和切换记录，生成 Orca 历史条目 |
| `src/orca/managed.ts`、`src/orca/native.ts`、`src/orca/refresh.ts` | 隔离运行 Orca，暂存和核验离线历史，同步更新会话副本 |
| `src/t3/`、`src/orca/` | 两个应用的连接和接口 |
| `src/sessions/` | 读写 agent 的会话文件 |
| `assets/readme/src/` | README 配图的源文件，导出命令写在每个文件开头 |

## 发布

推送 `v*` 标签会触发 [release.yml](workflows/release.yml)：跑完测试后发布到 npm，并附上 `.tgz` 创建 GitHub Release。

```sh
npm version patch   # 或 minor / major
git push origin main --follow-tags
```

首次发布需在仓库 Secrets 中配置 `NPM_TOKEN`（或本地 `npm publish` 一次）；包创建后可在 npmjs.com 的 Package Settings → Trusted Publisher 绑定本仓库的 `release.yml`，之后无需密钥即可通过 OIDC 发布。
