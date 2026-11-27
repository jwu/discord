# GitHub 项目动态 Bot

一个 Node.js 进程运行 Discord Bot 和 Pi Durable。每个项目频道可以订阅一批 GitHub 仓库，Bot 定时播报这些仓库的新事件。频道成员可以 @ Bot 查询同一批仓库的近期动态，也可以直接回复 Bot 的消息继续提问。播报上下文按仓库保存，问答从当前频道或线程的回复链获取上下文。

## 开发运行

需要 Node.js 24+。`npm start` 直接运行 TypeScript 入口，无需预编译。在 Discord Developer Portal 创建应用，用 `bot` 安装范围将它加入服务器。在 **Bot > Privileged Gateway Intents** 中开启 **Message Content Intent**。给 Bot 授予 **View Channel**、**Send Messages**、**Read Message History** 和 **Send Messages in Threads** 权限。开启 Discord 开发者模式后，复制服务器和频道的 ID。 [Discord Developer Portal](https://discord.com/developers/applications)

仓库根目录的 `./settings.test.json` 用于测试，`./settings.json` 用于正式部署。部署时把正式配置复制到目标主机的 `~/.config/discord-bot/settings.json`。两份文件各自包含凭据和运行设置，并由 Git 忽略。下面是本地测试示例。将 Token 和 Discord ID 换成实际值，并把文件权限设为 `0600`。

```json
{
  "DISCORD_BOT_TOKEN": "填写 Bot Token",
  "DISCORD_GUILD_ID": "123456789012345678",
  "DISCORD_CHANNEL_REPOS": {
    "123456789012345679": ["jwu/discord-bot-sandbox"],
    "123456789012345680": ["cli/cli", "astral-sh/uv"]
  },
  "DISCORD_MODEL_PROVIDER": "magpie",
  "POLL_INTERVAL_SECONDS": 60,
  "STATE_PATH": "./github-discord-test.sqlite3",
  "DISCORD_ASK_STATE_PATH": "./discord-ask-test.sqlite3"
}
```

```sh
npm ci
npm start -- ./settings.test.json
```

示例使用本机 Magpie，默认地址为 `http://127.0.0.1:3425/v1`，默认模型为 `group/workhorse`。请先启动 Magpie。使用 OpenAI 直连时，把 `DISCORD_MODEL_PROVIDER` 设为 `openai` 并提供 `OPENAI_API_KEY`。

启动后，Bot 会立即轮询一次。在配置的频道发送「@Bot 最近有哪些 PR 关闭了？」。直接回复 Bot 的答案即可续聊，关闭回复提醒也能触发。仓库首次轮询只记录基线，后续发现的新事件才会播报。Bot 处理 Push、PR 新建／重开／关闭、Issue 新建／重开／关闭和 Release。PR 事件明确提供合并状态时，播报才会标明已合并。

| 可选配置 | 用途 |
| --- | --- |
| `GITHUB_TOKEN` | 提高 GitHub 请求额度，或读取凭据有权访问的仓库。频道成员可以通过播报和提问看到该频道订阅的仓库动态。 |
| `POLL_INTERVAL_SECONDS` | 两轮播报轮询之间的等待间隔，默认 300 秒，最小 60 秒。 |
| `ANNOUNCEMENT_MAX_AGE_MINUTES` | 播报允许的事件时长上限，单位为分钟，默认 60。 |
| `STATE_PATH` | 播报 SQLite 的基础路径，默认 `github-discord.sqlite3`。每个频道的文件名会加入频道 ID。 |
| `DISCORD_ASK_STATE_PATH` | Pi Durable 的 SQLite 路径，默认配置值 `discord-ask.sqlite3`。`:memory:` 使用内存库。已有 `.messages.sqlite3` 后缀时直接使用，末尾是 `.sqlite3` 时替换为 `.messages.sqlite3`，其余路径追加 `.messages.sqlite3`。 |
| `DISCORD_MODEL_PROVIDER` | `openai` 或 `magpie`，默认 `openai`。 |
| `DISCORD_ASK_MODEL` | 播报和问答共用的模型 ID。OpenAI 默认 `gpt-5-mini`，Magpie 默认 `group/workhorse`。 |
| `MAGPIE_BASE_URL` | Magpie 的 Chat Completions API 地址，默认 `http://127.0.0.1:3425/v1`。 |
| `MAGPIE_API_KEY` | Magpie 接口凭据。本机默认值为 `magpie`，受保护的独立入口可显式配置。 |
| `MAGPIE_ALLOW_UNLISTED_MODEL` | 当明确填写了 `DISCORD_ASK_MODEL`，且 Magpie 可以按 ID 请求该模型，但未在 `/v1/models` 列出时，可设为 `true`。 |

播报每轮读取每个仓库最近 100 条 GitHub Events，问答读取最近 30 条。高频仓库或长时间停机可能超出这个窗口，事件到达也可能延迟。问题和相关事件会发送给模型服务。 [GitHub Events API](https://docs.github.com/en/rest/activity/events#list-repository-events)

## 频道订阅

在 `settings.json` 的 `DISCORD_CHANNEL_REPOS` 中，键是同一服务器内的 Discord 频道 ID。值可以是 `owner/repo` 数组，也可以是带 `repos` 和 `events` 的订阅对象。正式部署由 Quadlet 只读挂载对应的 `settings.json`。

同一个仓库可以出现在多个频道的订阅中。Bot 每轮只拉取该仓库一次，各频道独立判断哪些事件需要播报。频道首次订阅仓库时先建立基线。问答只在已订阅的频道及其下属线程触发。线程沿用父频道的仓库订阅，回答发送到提问所在的频道或线程。Forum 和 Media 父频道无法订阅，因此它们下属的帖子线程也不在问答范围内。

每个频道使用独立的播报 SQLite 文件。例如，`STATE_PATH` 是 `github-discord.sqlite3` 时，频道 `123456789012345680` 使用 `github-discord.123456789012345680.sqlite3`。迁移旧部署时，把已有播报库备份到原频道对应的文件名，以沿用已见事件和待发队列。[迁移步骤](docs/container-deployment.md#迁移已有播报库)

每条提问使用独立会话，最多读取同一频道或线程内最近 8 条回复链消息。回答中的项目事实以最新 GitHub 快照为准。为私有仓库配置订阅时，频道的访问权限决定谁能看到播报和回答。

### 播报事件

在频道订阅里设置 `events`，选择要播报的事件类型。同一个仓库可以在不同频道使用不同的列表。

```json
{
  "DISCORD_CHANNEL_REPOS": {
    "123456789012345679": {
      "repos": ["cli/cli", "astral-sh/uv"],
      "events": ["issues", "pull_request"]
    },
    "123456789012345680": {
      "repos": ["cli/cli"],
      "events": ["push", "release"]
    }
  }
}
```

| `events` 值 | 播报内容 |
| --- | --- |
| `push` | GitHub 推送事件。一次推送可包含多个 commit，摘要附提交或比较链接。 |
| `issues` | Issue 新建、重开、关闭。 |
| `pull_request` | PR 新建、重开、关闭。事件明确标记已合并时，摘要会注明。 |
| `release` | GitHub Release 或预发行版本发布。 |
| `issue_comment` | Issue 或 PR 讨论区新增评论。 |
| `pull_request_review_comment` | PR diff 上新增行内评论。 |
| `commit_comment` | commit 上新增评论。 |

省略 `events` 或沿用仓库数组时，默认播报 Push、Issue、PR 和 Release。各类评论通过 `events` 单独启用，播报会使用 GitHub 提供的评论内容和原文链接。设为 `[]` 可以暂停该频道的播报，仍可 @ Bot 查询订阅仓库。重启后应用新配置，未发出的旧批次也会按新规则过滤。重新启用事件类型时，Bot 不补发已见过的事件。

每轮以 GitHub 事件的 `created_at` 判断时效。超过 `ANNOUNCEMENT_MAX_AGE_MINUTES` 或缺少有效时间的事件只记为已见。待发队列在后续轮询也会过滤过期事件，混合批次仅用剩余事件重新生成摘要。问答继续查询 GitHub 返回的近期事件。 GitHub Events 可能延迟到达，较短的时限会略过更多延迟事件。 [GitHub Events API](https://docs.github.com/en/rest/activity/events#list-repository-events)

## 测试环境联调

测试和正式实例共用同一个 Discord 应用和 `DISCORD_BOT_TOKEN`。把应用分别安装到两个服务器，两份 `settings.json` 各自配置自己的 `DISCORD_GUILD_ID`、频道订阅和 SQLite 路径。测试实例订阅 `jwu/discord-bot-sandbox`。

并行联调时，两个实例都要运行带服务器过滤的版本。每个实例只在自己的服务器响应。从仓库根目录用 `npm start -- ./settings.test.json` 启动一个测试实例，然后在测试和正式频道各 @ Bot 提问一次，确认每个频道只收到一次回复。测试实例完成首轮 GitHub 轮询后，可以向沙盒推送提交验证播报。

## 状态与重启

升级后，Pi Durable 默认使用 `discord-ask.messages.sqlite3`，启动日志会显示实际路径。`/state/custom` 和 `/state/custom.sqlite3` 都会解析到 `/state/custom.messages.sqlite3`，请为不同实例选择不同的派生路径。常规部署应配置基础路径，由程序派生运行文件名。仅在明确选择新版问答库时，才把 `DISCORD_ASK_STATE_PATH` 显式设为以 `.messages.sqlite3` 结尾的路径。把新库纳入备份和监控，旧会话库保存在原路径以备回滚。续聊从 Discord 回复链获取上下文。每份状态只由一个 Bot 实例写入。

待播报事件和生成后的摘要都会落盘。发送失败后会重试已保存的摘要，并复用 Discord 消息 nonce。Discord 只在有限时间内按 nonce 去重。如果 Discord 已接受消息，但进程在确认成功前中断且超出该窗口后才重试，可能出现重复播报。Pi Durable 按消息 ID 对同一提问去重。重启时尚未发送的 Discord 问答回复不会自动补发。

用 `npm run typecheck` 运行严格类型检查。用 `npm test` 离线验证旧库兼容、播报补发、频道订阅和问答持久化。

## 部署

正式部署以 GitHub 已发布的稳定 Release 为入口。测试服验收通过后发布版本，再由部署人员从该 Release 的 tag 构建和部署。[正式发布与容器部署](docs/container-deployment.md#正式发布门槛) · [网络与权限边界](docs/deployment-security.md)
