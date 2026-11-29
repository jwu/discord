# Discord 服务与 Agent 部署安全

本文记录开发主机的已知边界和容器部署的验收条件。安装与运行步骤见 [Discord Bot 容器部署](container-deployment.md)。

## 现有服务和开发环境

- Bot 使用 Discord Gateway 的 `Guilds`、`GuildMessages` 和 `MessageContent` intents 接收服务器消息。在 Developer Portal 的 **Bot > Privileged Gateway Intents** 中开启 **Message Content Intent**。Bot 按频道配置的间隔轮询 GitHub 仓库，并用同一个 Pi Durable 实例生成即时播报、定时汇总和回答。它只需出站连接，未注册 Shell 或文件工具。可选 `GITHUB_TOKEN` 的仓库权限也适用于问答，配置仓库时应考虑项目频道成员的可见范围。
- 开发机当前能连接局域网内多台设备的 SSH 端口，并运行着 Tailscale。此前三次 SSH 登录尝试均在主机密钥校验阶段终止，尚未进入账号认证。SSH 登录失败不能证明网络已隔离。
- 开发会话以 `jwu` 运行，能读取其 `~/.ssh` 目录，且账号属于 `docker` 和 `wheel` 组。现场检查发现宿主机的 `22`、`7890`、`9090` 在通配地址监听。实际可达范围尚未验证，部署时以目标主机的监听地址和防火墙规则为准。

## 容器部署边界

- **单进程运行 Bot 和 Pi Durable。** 服务由同一个 Node.js 进程持有 Discord Token 和模型调用能力。仓库问答的工具可查询当前频道订阅仓库的 Issue、PR 和 PR 变更文件。Bot 负责验证仓库范围和参数，再向 GitHub 发起请求。应用未给模型注册 Shell、文件或通用网络工具。
- **只挂载必要资源。** rootless 容器挂载专用配置和 SQLite 状态目录，以及两个受限通信 socket。个人目录、SSH agent、Docker socket 和 Podman socket 都不挂载。若未来接入能执行外部用户代码的 Agent，重新评估进程拆分和独立虚拟机。
- **由宿主机限制连接。** 容器的 `Network=none` 仅保留回环接口。主机出口只接受 Discord REST、Discord Gateway 和 GitHub API 的 HTTPS 隧道。Magpie socket 只转发查询模型和生成回答的接口。

## 上线前验证

- 从容器测试 Discord REST、Gateway WebSocket、GitHub Events 和 Magpie 问答。服务只需要出站连接。
- 检查容器网络接口与挂载，并验证出口拒绝宿主机、局域网、Tailscale、其他网站和 Magpie 管理接口。
- 给 Bot 授予 **View Channel**、**Send Messages**、**Read Message History** 和 **Send Messages in Threads**。在已订阅频道及其下属线程验证 @ Bot 和直接回复均能触发问答，并确认未订阅频道没有回复。应用命令权限无法限制消息触发。用频道和线程的访问及发言权限控制可参与问答的成员。
