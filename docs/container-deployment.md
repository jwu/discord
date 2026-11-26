# Discord Bot 容器部署

Bot 和 Pi Durable 共用一个 rootless Podman 容器，由用户级 systemd 管理。容器使用 `Network=none`、只读根文件系统、无 Linux capabilities，且没有公开端口。用户级服务只向容器提供两个 Unix socket。一个通过宿主机 `127.0.0.1:7890` 代理转发 Discord 和 GitHub 的 HTTPS 连接，另一个转发宿主机 Magpie 的 `/v1/models` 和 `/v1/chat/completions`。Magpie 部署在宿主机的 `127.0.0.1:3425`。

## 安装与启动

需要支持 Quadlet 的 rootless Podman、宿主机 `/usr/bin/node`、Magpie 和本机代理。镜像内使用 Node.js 24。只在构建时使用宿主机网络让构建进程访问代理并下载公开依赖。服务运行时由 Quadlet 设置 `Network=none`。在仓库根目录维护正式环境的 `settings.json`。文件包含 Bot 凭据、频道订阅和运行参数，权限为 `0600`。部署时从目标主机上的工作副本运行以下命令，把这份配置安装到服务读取的位置。 [配置格式](../README.md#开发运行)

```sh
HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 \
http_proxy=http://127.0.0.1:7890 https_proxy=http://127.0.0.1:7890 \
  podman build --network=host --layers -t localhost/discord-project-bot:local -f Containerfile .

install -d -m 0700 ~/.config/discord-bot ~/.local/lib/discord-bot ~/.local/share/discord-bot
install -d -m 0755 ~/.config/systemd/user ~/.config/containers/systemd
install -m 0600 ./settings.json ~/.config/discord-bot/settings.json
install -m 0644 deploy/egress-relay.mjs ~/.local/lib/discord-bot/egress-relay.mjs
install -m 0644 deploy/discord-bot-egress.service ~/.config/systemd/user/
install -m 0644 deploy/discord-bot.container ~/.config/containers/systemd/
systemctl --user daemon-reload
```

Quadlet 把 `settings.json` 只读挂载到 `/run/discord-bot/settings.json`，容器用该文件启动。正式配置的 `DISCORD_MODEL_PROVIDER` 设为 `magpie`，`MAGPIE_BASE_URL` 设为 `http://127.0.0.1:3425/v1`。默认生产状态目录挂载到 `/state`，`STATE_PATH` 设为 `/state/github-discord.sqlite3`，`DISCORD_ASK_STATE_PATH` 设为 `/state/discord-ask.sqlite3`。从旧部署迁移时，将原 `DISCORD_CHANNEL_ID` 和对应订阅一起写入 `settings.json` 以沿用旧播报库。从前台或旧后台 Bot 迁移时，先停止旧进程，再把两个现有 SQLite 数据库备份到 `~/.local/share/discord-bot/`，分别命名为 `github-discord.sqlite3` 和 `discord-ask.sqlite3`。SQLite 使用 WAL 时，应通过 SQLite 的备份接口复制，或在确认 WAL 已完成检查点后复制。保留 `0600` 的权限。

```sh
systemctl --user start discord-bot.service
journalctl --user -u discord-bot.service -f
```

Quadlet 配置随用户的 `default.target` 启动。要在主机重启后无需登录即可启动，需要该用户的 systemd linger，以及 Magpie 和代理也随主机启动。更新镜像后重启 `discord-bot.service`。更新出口脚本后，安装新版文件并重启 `discord-bot-egress.service`。只更新正式配置时，从仓库根目录重新运行 `install -m 0600 ./settings.json ~/.config/discord-bot/settings.json`，再重启 Bot 以加载新配置。迁移旧部署时，同步新版 Quadlet 和镜像，并在重启前执行 `systemctl --user daemon-reload`。

## 验收

- 用 `podman inspect discord-project-bot` 确认网络模式为 `none`，并验证容器没有到宿主机、局域网或 Tailscale 的直接网络路由。
- 验证出口只接收 Discord REST、Discord Gateway 和 GitHub API 的目标地址。验证 Magpie 模型接口可用以及管理接口拒绝访问。
- 在配置频道试 `/ask`，确认模型回复。首轮初始化的仓库只记录基线，之后发现新事件才播报。重启后检查播报去重和问答会话状态都保留。
