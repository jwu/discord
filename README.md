# GitHub 项目动态 Bot

一个 Node.js 进程运行 Discord Bot 和 Pi Durable。Bot 定时拉取 GitHub 新事件，Agent 把变更整理成中文摘要并播报到项目频道。频道成员可以通过 `/ask` 提问，Agent 根据近期 GitHub 事件在同一频道回答。播报上下文按仓库保存，问答上下文按服务器、频道和提问者保存。

## 开发运行

需要 Node.js 24+。`npm start` 直接运行 TypeScript 入口，无需预编译。在 Discord Developer Portal 创建应用，用 `bot` 与 `applications.commands` 安装范围将它加入服务器。Bot 需要能查看目标频道并发送消息。开启 Discord 开发者模式后，复制服务器和频道的 ID。 [Discord Developer Portal](https://discord.com/developers/applications)

```sh
npm ci
export GITHUB_REPOS='cli/cli,astral-sh/uv'
export DISCORD_GUILD_ID='123456789012345678'
export DISCORD_CHANNEL_ID='123456789012345679'
read -rs DISCORD_BOT_TOKEN
export DISCORD_BOT_TOKEN
export DISCORD_MODEL_PROVIDER=magpie
npm start
```

若用 `.env` 保存配置，可以运行 `node --env-file=.env discord_bot.ts` 显式加载。上面的示例使用本机 Magpie，默认地址为 `http://127.0.0.1:3425/v1`，默认模型为 `group/workhorse`。请先启动 Magpie。使用 OpenAI 直连时，设置 `DISCORD_MODEL_PROVIDER=openai`，并提供 `OPENAI_API_KEY`。若未指定 provider，默认走 OpenAI。

启动后，Bot 会注册服务器命令 `/ask` 并立即轮询一次。在配置的频道试问「最近有哪些 PR 关闭了？」或「最近发了哪个版本？」。仓库首次轮询只记录基线，后续发现的新事件才会播报。Bot 处理 Push、PR 新建／重开／关闭、Issue 新建／重开／关闭和 Release。PR 事件明确提供合并状态时，播报才会标明已合并。

| 可选配置 | 用途 |
| --- | --- |
| `GITHUB_TOKEN` | 提高 GitHub 请求额度，或读取凭据有权访问的仓库。播报和 `/ask` 共用这份仓库配置，频道成员能看到涉及这些仓库的回答。 |
| `POLL_INTERVAL_SECONDS` | 两轮播报轮询之间的等待间隔，默认 300 秒，最小 60 秒。 |
| `STATE_PATH` | 播报状态和待发队列 SQLite 路径，默认 `github-discord.sqlite3`。 |
| `DISCORD_ASK_STATE_PATH` | Pi Durable 的对话和任务 SQLite 路径，默认 `discord-ask.sqlite3`。 |
| `DISCORD_MODEL_PROVIDER` | `openai` 或 `magpie`，默认 `openai`。 |
| `DISCORD_ASK_MODEL` | 播报和问答共用的模型 ID。OpenAI 默认 `gpt-5-mini`，Magpie 默认 `group/workhorse`。 |
| `MAGPIE_BASE_URL` | Magpie 的 Chat Completions API 地址，默认 `http://127.0.0.1:3425/v1`。 |
| `MAGPIE_API_KEY` | Magpie 接口凭据。本机默认值为 `magpie`，受保护的独立入口可显式配置。 |
| `MAGPIE_ALLOW_UNLISTED_MODEL` | 当明确填写了 `DISCORD_ASK_MODEL`，且 Magpie 可以按 ID 请求该模型，但未在 `/v1/models` 列出时，可设为 `true`。 |

播报每轮读取每个仓库最近 100 条 GitHub Events，问答读取最近 30 条。高频仓库或长时间停机可能超出这个窗口，事件到达也可能延迟。问题和相关事件会发送给模型服务。 [GitHub Events API](https://docs.github.com/en/rest/activity/events#list-repository-events)

## 状态与重启

如果从 Python 播报迁移，停止旧进程，继续使用原来的 `STATE_PATH`。新服务会读取旧库的仓库基线和已见事件记录。原脚本保留供参考，正常运行只需 `npm start`。上一版问答的会话库也可继续使用。每份状态只由一个 Bot 实例写入。

待播报事件和生成后的摘要都会落盘。发送失败后会重试已保存的摘要，并复用 Discord 消息 nonce。Discord 只在有限时间内按 nonce 去重。如果 Discord 已接受消息，但进程在确认成功前中断且超出该窗口后才重试，可能出现重复播报。Pi Durable 会保留问答上下文，重启时尚未发送的 Discord 交互回复不会自动补发。

用 `npm run typecheck` 运行严格类型检查。用 `npm test` 离线验证旧库兼容、播报补发和问答持久化。

## 部署

Rootless Podman 部署步骤见 [Discord Bot 容器部署](docs/container-deployment.md)。网络与权限边界见 [Discord 服务与 Agent 部署安全](docs/deployment-security.md)。
