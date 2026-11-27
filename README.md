# GitHub 项目动态 Bot

一个 Node.js 进程运行 Discord Bot 和 Pi Durable。每个项目频道可以订阅一批 GitHub 仓库，Bot 定时播报这些仓库的新事件。频道成员可以通过 `/ask` 查询同一批仓库的近期动态。播报上下文按仓库保存，问答上下文按服务器、频道、提问者和订阅仓库集合保存。

## 开发运行

需要 Node.js 24+。`npm start` 直接运行 TypeScript 入口，无需预编译。在 Discord Developer Portal 创建应用，用 `bot` 与 `applications.commands` 安装范围将它加入服务器。Bot 需要能查看目标频道并发送消息。开启 Discord 开发者模式后，复制服务器和频道的 ID。 [Discord Developer Portal](https://discord.com/developers/applications)

仓库根目录的 `./settings.test.json` 用于测试，`./settings.json` 用于正式部署。部署时把正式配置复制到目标主机的 `~/.config/discord-bot/settings.json`。两份文件各自包含凭据和运行设置，并由 Git 忽略。下面是本地测试示例。将 Token 和 Discord ID 换成实际值，并把文件权限设为 `0600`。

```json
{
  "DISCORD_BOT_TOKEN": "填写 Bot Token",
  "DISCORD_GUILD_ID": "123456789012345678",
  "DISCORD_CHANNEL_REPOS": {
    "123456789012345679": {
      "repos": ["jwu/discord-bot-sandbox", "cli/cli"],
      "pollIntervalSeconds": 60
    },
    "123456789012345680": ["cli/cli", "astral-sh/uv"]
  },
  "DISCORD_MODEL_PROVIDER": "magpie",
  "POLL_INTERVAL_SECONDS": 300,
  "STATE_PATH": "./github-discord-test.sqlite3",
  "DISCORD_ASK_STATE_PATH": "./discord-ask-test.sqlite3"
}
```

```sh
npm ci
npm start -- ./settings.test.json
```

示例使用本机 Magpie，默认地址为 `http://127.0.0.1:3425/v1`，默认模型为 `group/workhorse`。请先启动 Magpie。使用 OpenAI 直连时，把 `DISCORD_MODEL_PROVIDER` 设为 `openai` 并提供 `OPENAI_API_KEY`。

启动后，Bot 会注册服务器命令 `/ask` 并立即轮询所有订阅频道。在配置的频道试问「最近有哪些 PR 关闭了？」或「最近发了哪个版本？」。仓库首次轮询只记录基线，后续发现的新事件才会播报。Bot 处理 Push、PR 新建／重开／关闭、Issue 新建／重开／关闭和 Release。PR 事件明确提供合并状态时，播报才会标明已合并。

| 可选配置 | 用途 |
| --- | --- |
| `GITHUB_TOKEN` | 提高 GitHub 请求额度，或读取凭据有权访问的仓库。频道成员可以通过播报和 `/ask` 看到该频道订阅的仓库动态。 |
| `POLL_INTERVAL_SECONDS` | 频道播报轮询的默认间隔，默认 300 秒。设为 60 到 2147483 之间的 JSON 整数。 |
| `ANNOUNCEMENT_MAX_AGE_MINUTES` | 播报允许的事件时长上限，单位为分钟，默认 60。 |
| `STATE_PATH` | 播报 SQLite 的基础路径，默认 `github-discord.sqlite3`。每个频道的文件名会加入频道 ID。 |
| `DISCORD_ASK_STATE_PATH` | Pi Durable 的对话和任务 SQLite 路径，默认 `discord-ask.sqlite3`。 |
| `DISCORD_MODEL_PROVIDER` | `openai` 或 `magpie`，默认 `openai`。 |
| `DISCORD_ASK_MODEL` | 播报和问答共用的模型 ID。OpenAI 默认 `gpt-5-mini`，Magpie 默认 `group/workhorse`。 |
| `MAGPIE_BASE_URL` | Magpie 的 Chat Completions API 地址，默认 `http://127.0.0.1:3425/v1`。 |
| `MAGPIE_API_KEY` | Magpie 接口凭据。本机默认值为 `magpie`，受保护的独立入口可显式配置。 |
| `MAGPIE_ALLOW_UNLISTED_MODEL` | 当明确填写了 `DISCORD_ASK_MODEL`，且 Magpie 可以按 ID 请求该模型，但未在 `/v1/models` 列出时，可设为 `true`。 |

播报每轮读取到期频道所订阅仓库的最近 100 条 GitHub Events，问答读取最近 30 条。高频仓库或长时间停机可能超出这个窗口，事件到达也可能延迟。问题和相关事件会发送给模型服务。 [GitHub Events API](https://docs.github.com/en/rest/activity/events#list-repository-events)

## 频道订阅

在 `settings.json` 的 `DISCORD_CHANNEL_REPOS` 中，键是同一服务器内的 Discord 频道 ID。值可以是 `owner/repo` 数组，也可以是包含 `repos` 以及可选 `events` 和 `pollIntervalSeconds` 的订阅对象。正式部署由 Quadlet 只读挂载对应的 `settings.json`。

`pollIntervalSeconds` 为频道设置独立的轮询间隔，取值为 60 到 2147483 之间的 JSON 整数。省略该字段、使用仓库数组或沿用 `DISCORD_CHANNEL_ID` 与 `GITHUB_REPOS` 的环境变量写法时，频道使用全局 `POLL_INTERVAL_SECONDS`。每个频道从本轮处理完成时开始计时。

同一个仓库可以出现在多个频道的订阅中。Bot 合并同一轮到期的频道，共享仓库在该轮只拉取一次。各频道独立判断哪些事件需要播报。频道首次订阅仓库时先建立基线。`/ask` 只查询提问频道订阅的仓库，未配置的频道会收到私密提示。

每个频道使用独立的播报 SQLite 文件。例如，`STATE_PATH` 是 `github-discord.sqlite3` 时，频道 `123456789012345680` 使用 `github-discord.123456789012345680.sqlite3`。迁移旧部署时，把已有播报库备份到原频道对应的文件名，以沿用已见事件和待发队列。[迁移步骤](docs/container-deployment.md#迁移已有播报库)

升级后首次提问会开启新的问答上下文。之后修改频道的订阅仓库集合时也会开启新上下文，以避免沿用已移除仓库的旧问答。为私有仓库配置订阅时，频道的访问权限决定谁能看到播报和回答。

### 播报事件

在频道订阅里设置 `events`，选择要播报的事件类型。同一个仓库可以在不同频道使用不同的列表。

```json
{
  "DISCORD_CHANNEL_REPOS": {
    "123456789012345679": {
      "repos": ["cli/cli", "astral-sh/uv"],
      "events": ["issues", "pull_request"],
      "pollIntervalSeconds": 120
    },
    "123456789012345680": {
      "repos": ["cli/cli", "nodejs/node"],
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

省略 `events` 或沿用仓库数组时，默认播报 Push、Issue、PR 和 Release。各类评论通过 `events` 单独启用，播报会使用 GitHub 提供的评论内容和原文链接。将 `events` 设为 `[]` 或 `{}` 会暂停新播报，`/ask` 仍可查询订阅仓库。暂停时，结果未知的批次仍用原 nonce 重试。其余已排队批次原样保留，整批过期后删除。恢复播报时，未发送或已确认未送达的批次按当时的订阅和时效重新过滤。

每轮以 GitHub 事件的 `created_at` 判断时效。超过 `ANNOUNCEMENT_MAX_AGE_MINUTES` 或缺少有效时间的事件只记为已见。未发送或已确认未送达的批次在后续轮询也会过滤过期事件，混合批次仅用剩余事件重新生成摘要。`/ask` 继续查询 GitHub 返回的近期事件。 GitHub Events 可能延迟到达，较短的时限会略过更多延迟事件。 [GitHub Events API](https://docs.github.com/en/rest/activity/events#list-repository-events)

## 测试环境联调

测试和正式实例共用同一个 Discord 应用和 `DISCORD_BOT_TOKEN`。把应用分别安装到两个服务器，两份 `settings.json` 各自配置自己的 `DISCORD_GUILD_ID`、频道订阅和 SQLite 路径。测试实例订阅 `jwu/discord-bot-sandbox`。

并行联调时，两个实例都要运行带服务器过滤的版本。每个实例收到其他服务器的 `/ask` 会直接返回。从仓库根目录用 `npm start -- ./settings.test.json` 启动一个测试实例，然后在测试和正式频道各试一次 `/ask`，确认每个频道只收到一次回复。测试实例完成首轮 GitHub 轮询后，可以向沙盒推送提交验证播报。

## 状态与重启

问答会话库可以继续使用原来的 `DISCORD_ASK_STATE_PATH`。每份状态只由一个 Bot 实例写入。

待播报事件和生成后的摘要都会落盘。单次发送最多等待 30 秒。结果未知的批次会保留原事件、摘要和 Discord 消息 nonce，并把频道的下一轮轮询间隔缩短到 60 秒。这次重试会完整轮询一次该频道，重新拉取它订阅的所有仓库。未配置 `GITHUB_TOKEN` 时，请将这些拉取计入 GitHub API 请求额度。只要播报库仍打开，晚到的成功响应也会清除待发批次。Discord 仅在最近几分钟内按 nonce 去重。长时间停机、限流或上游请求延迟都可能让重试超出去重窗口，届时可能出现重复播报。Bot 不查询 Discord 历史来对账。

Pi Durable 会保留问答上下文，重启时尚未发送的 Discord 交互回复不会自动补发。

用 `npm run typecheck` 运行严格类型检查。用 `npm test` 离线验证旧库兼容、播报补发、频道订阅与轮询调度、问答持久化。

## 部署

正式部署以 GitHub 已发布的稳定 Release 为入口。测试服验收通过后发布版本，再由部署人员从该 Release 的 tag 构建和部署。[正式发布与容器部署](docs/container-deployment.md#正式发布门槛) · [网络与权限边界](docs/deployment-security.md)
