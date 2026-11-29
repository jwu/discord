# GitHub 项目动态 Bot

一个把 GitHub 仓库动态带到 Discord 的 Bot。每个频道可以订阅不同的仓库，接收播报，也可以直接向 Bot 查询项目动态。

## 功能

- **仓库播报**。按频道订阅仓库，选择即时推送或定时汇总。支持 Push、Issue、PR、Release 和评论。
- **频道问答**。在频道或线程里 @ Bot 查询订阅仓库，也可以设置仅问答频道进行普通对话。
- **反馈建单**。启用后，成员可以在 Discord 提交 Bot 改进建议，由 Bot 在指定的 GitHub 仓库创建 Issue。

## 安装与配置

1. 安装 Node.js 24 或更新版本，克隆仓库并进入目录，运行 `npm ci`。
2. 创建 Discord 应用，用 `bot` 安装范围将 Bot 加入服务器。在 **Bot → Privileged Gateway Intents** 下开启 **Message Content Intent**，授予 **View Channel**、**Send Messages**、**Read Message History** 和 **Send Messages in Threads** 权限。开启 Discord 开发者模式，复制服务器和频道 ID。 [Discord Developer Portal](https://discord.com/developers/applications)
3. 在仓库根目录创建 `settings.test.json`，复制下方示例并替换 Bot Token、服务器 ID、频道 ID 和仓库名。用 `chmod 600 settings.test.json` 限制文件权限。示例使用本机 Magpie（默认 `http://127.0.0.1:3425/v1`）。启动 Bot 前先启动 Magpie，并确认它提供默认模型 `group/workhorse`，或将 `DISCORD_ASK_MODEL` 设为 Magpie 提供的模型 ID。本地也可以把 `DISCORD_MODEL_PROVIDER` 改为 `openai`，并在同一 JSON 文件中填写 `OPENAI_API_KEY`。

```json
{
  "DISCORD_BOT_TOKEN": "替换为 Bot Token",
  "DISCORD_GUILD_ID": "123456789012345678",
  "DISCORD_CHANNEL_REPOS": {
    "123456789012345679": {
      "repos": ["cli/cli", "astral-sh/uv"],
      "events": { "push": null, "issues": 3600 },
      "pollIntervalSeconds": 300
    }
  },
  "DISCORD_ASK_CHANNELS": ["123456789012345680"],
  "DISCORD_MODEL_PROVIDER": "magpie",
  "STATE_PATH": "/state/github-discord.sqlite3",
  "DISCORD_ASK_STATE_PATH": "/state/discord-ask.sqlite3"
}
```

本地运行时，去掉两个状态路径的 `/state/` 前缀，让 SQLite 文件写入当前目录。容器部署使用示例中的绝对路径。

```sh
npm start -- ./settings.test.json
```

| 配置 | 用途 |
| --- | --- |
| `DISCORD_CHANNEL_REPOS` | 以频道 ID 为键。值可以是 `owner/repo` 数组，也可以是示例中的订阅对象。要在线程里问答，请配置父频道 ID。省略 `events` 时，默认即时播报 Push、Issue、PR 和 Release。示例中 Push 即时推送，Issue 每小时汇总。 |
| `DISCORD_ASK_CHANNELS` | 可选。填写仅问答频道的 ID，与订阅频道分开。 |
| `GITHUB_TOKEN` | 可选。提高 GitHub 请求额度，或访问令牌有权限的私有仓库。频道成员可以看到频道订阅的仓库动态。 |
| `GITHUB_FEEDBACK_TOKEN` | 可选。使用独立的 GitHub Issues 写入令牌启用反馈。默认提交到 `jwu/discord`，可用 `GITHUB_FEEDBACK_REPO` 更换目标。 |

完整的事件类型、模型参数和状态路径见[配置与运行参考](docs/configuration.md)。

## 使用

- **接收播报**。首次轮询建立基线，后续发现的新事件才会播报。
- **查询仓库**。在订阅频道或其线程发送「@Bot 最近有哪些 PR 关闭了？」。直接回复 Bot 的回答即可追问。
- **普通问答**。在仅问答频道或其线程里，每次提问或追问都在消息正文中 @ Bot。
- **提交建议**。启用反馈后，发送「@Bot 以后播报把版本号放到第一行」。普通改进建议建单时会提交频道名、Discord 用户名和建议内容。 [反馈说明](docs/configuration.md#bot-改进建议)

## 部署

正式环境使用 Linux 上的 rootless Podman、Quadlet 和宿主机 Magpie。将正式环境的配置保存为仓库根目录的 `settings.json`，保留示例中的 `/state/` 路径，并将文件权限设为 `0600`。在 Mac 的仓库目录运行以下命令，将 `vX.Y.Z` 替换为 GitHub 上已发布的稳定 Release 标签。

```sh
npm run deploy -- vX.Y.Z
```

部署前置条件、预检和回滚见[容器部署指南](docs/container-deployment.md#从-mac-一键部署)。网络与权限设置见[部署安全](docs/deployment-security.md)。

## 其他

- 本地检查可运行 `npm run typecheck` 和 `npm test`。
- 许可证为 [MIT](LICENSE)。
