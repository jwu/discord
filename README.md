# GitHub 项目动态 Bot

在 Discord 追踪 GitHub 仓库动态。

## 功能

- 按频道订阅仓库，即时播报或定时汇总 Push、Issue、PR、Release 和评论。
- @ Bot 查询仓库动态，也可设置仅问答频道。
- 将 Bot 改进建议提交为 GitHub Issue。

## 快速开始

需要 Node.js 24+。

```sh
git clone https://github.com/jwu/discord.git
cd discord
npm ci
```

创建 Discord Bot 和 `settings.test.json`，然后运行 `npm start -- ./settings.test.json`。 [配置指南](docs/configuration.md#配置示例)

## 使用

在订阅频道发送 `@Bot 最近有哪些 PR 合并了？`，直接回复 Bot 可继续追问。仅问答频道每次提问都需 @ Bot。

## 部署

按[容器部署指南](docs/container-deployment.md)配置目标主机，再指定已发布的稳定 Release 标签。

```sh
npm run deploy -- vX.Y.Z
```

## 许可证

未声明。
