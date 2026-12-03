# Discord Bot 容器部署

Bot 和 Pi Durable 共用一个 rootless Podman 容器，由用户级 systemd 管理。容器使用 `Network=none`、只读根文件系统、无 Linux capabilities，且没有公开端口。用户级服务只向容器提供两个 Unix socket。一个通过宿主机 `127.0.0.1:7890` 代理转发 Discord 和 GitHub 的 HTTPS 连接，另一个转发宿主机 Magpie 的 `/v1/models` 和 `/v1/chat/completions`。Magpie 部署在宿主机的 `127.0.0.1:3425`。

## 正式发布门槛

`npm run deploy -- vX.Y.Z` 是唯一的常规部署方式，只部署 GitHub 上已发布的稳定 Release。部署前以 GitHub Release 的发布状态为准。手工部署、手工迁移和手工修改正式配置仅作为应急备用，执行前必须经过用户同意。

1. 运行 `npm run typecheck` 和 `npm test`，在测试服完成这次变更涉及的消息问答和播报验收。
2. 将通过验收的提交推送到 `main`，在 GitHub 发布一个指向该提交的稳定 Release。
3. 发布 Release 后，由部署人员指定 tag 并启动部署。目标主机验证发布状态，从 tag 对应的干净源码构建和安装。

Release 的约定：

- 常规改动递增补丁号，如 `v0.3.8` 到 `v0.3.9`。标题即版本号。
- 说明用中文，按「## 改进」「## Bug 修复」分节，只写用户能感知的变化，省略没有内容的小节。
- `gh release create vX.Y.Z --target <完整 SHA>`。缩写 SHA 会被 GitHub 拒绝。
- 正式部署前先运行 `npm run deploy -- vX.Y.Z --dry-run`，通过后再正式部署。部署完成后确认本机的测试实例已关闭。

## 从 Mac 一键部署

在 Mac 的仓库目录使用 Node.js 24、npm 和 OpenSSH。为 `macmini-2012` 配置 SSH 别名及密钥认证，并先通过可信渠道核验目标机的主机密钥，将它加入本机的 `known_hosts`。部署使用严格主机密钥检查和非交互认证。本机配置必须是当前用户拥有的 `0600` 普通文件，经 SSH 标准输入传送。目标机的现用配置和暂存配置同样必须由部署用户拥有且权限为 `0600`。组或其他用户可写的父目录须设置 sticky 位。

目标机使用支持 Quadlet 的 Linux x86_64 或 aarch64，部署用户需启用 systemd linger，能访问用户级 systemd，并可运行 rootless Podman。Podman 的默认日志驱动必须支持回读，使用 `journald` 或 `k8s-file`。目标机还需 Git、GNU coreutils、`flock`、GitHub CLI 和服务使用的 `/usr/bin/node`。确认目标机上的 `gh` 已登录并可以查询 `jwu/discord`，checkout 的 `origin` 指向该仓库且可拉取发布 tag。代理和 Magpie 分别监听 `127.0.0.1:7890` 和 `127.0.0.1:3425`。通过一键部署发布的 Release 必须在镜像中包含 `check_settings.ts`，并在 Discord 频道校验完成后输出就绪标记。有仓库订阅时，Bot 会等至少一个频道的播报库打开后再输出。

从旧共享播报库升级时，一键部署会在最终停掉旧 Bot 并备份状态之后执行[自动迁移](#迁移已有播报库)。禁止在运行一键部署之前手工迁移。

```sh
npm run deploy -- v1.2.3
npm run deploy -- v1.2.3 --dry-run
npm run deploy -- v1.2.3 --host macmini-2012 --remote-dir /home/jwu/dev/jwu/discord --settings ./settings.json
npm run deploy -- --rollback
```

`--host`、`--remote-dir` 和 `--settings` 的默认值如上。`--dry-run` 会预检、在目标机原生构建候选镜像，并在候选镜像内离线校验暂存配置。配置校验容器禁用宿主日志，临时配置和 worktree 会清除。构建缓存可供后续部署复用。运行中的服务、安装文件和发布指针保持原状。

预检会比对现有 Bot 容器的镜像 ID 与 `:local`，两者不一致时会在切换前中止。如果 `:local` 已被删除，部署会按容器实际使用的 ID 保留旧镜像，供回滚时恢复 `:local`。正式切换会停止 Bot，复制整个状态目录，再替换配置、单元和转发脚本，更新 `:local` 镜像标签并启动服务。切换前会同时预留备份和恢复空间，每份副本按状态目录大小加 16 MiB 计算。同一文件系统需容纳两份，分开的文件系统各预留一份。手工回滚的恢复余量按当前状态和要恢复的备份中较大者计算。恢复复制开始前会再次检查一份副本所需的空间。健康检查读取本次启动的容器日志，在看到完整一行 `discord-project-bot ready` 或旧版就绪日志时判定就绪。旧日志兼容仍含配置校验入口的早期 Release，以及回滚后的旧版本。Bot 和出口服务均须保持 active，且 Bot 的 systemd 启动 ID 保持一致、自动重启计数为零。健康检查须在启动后约 110 秒内首次看到就绪标记，并继续确认服务稳定运行 10 秒。若截至该期限仍未看到就绪标记，部署会回滚。无法读取日志时立即报错。

发布记录和备份保存在目标机的 `~/.local/share/discord-bot-releases/`（`0700`）。`active` 文件中的 `current` 和 `previous` 两行分别指向当前记录和上一次切换前的记录。后者的 `state/` 保存停机时复制的整个状态目录，包括存在的 `.sqlite3`、`-wal` 和 `-shm` 文件。`--rollback` 会还原上一套文件、镜像和状态，并把撤下的一套保存为新的 `previous`。切换失败会恢复切换前的状态。恢复数据库会丢弃备份之后的写入，失败窗口内已发出的播报可能重发。全新安装失败时会清除本次的启动文件、`:local` 标签以及新建的状态，并让服务保持停止。首次在已有手工部署上运行时会备份正在使用的版本。

退出码 `0` 表示操作通过，`1` 表示切换前失败或中断，或没有可回滚的记录，`2` 表示切换失败或中断且已恢复，`3` 表示恢复或恢复后的健康检查失败，`75` 表示有其他部署持锁。发布指针提交后收到中断信号，仍返回 `0`。OpenSSH 通常以 `255` 报告连接失败。出现 `3` 时保留日志中指明的恢复记录和状态副本，包括仍存在的手工回滚状态暂存。

发布记录包含历史配置和凭据。需要释放空间时，在目标机获取发布目录 `.lock` 的排他锁，按 `recorded-at` 保留最近五份记录，并保留 `active` 引用的记录及仍需用于故障恢复的记录。再删除其余记录目录和对应的 `localhost/discord-project-bot:record-<目录名>` 镜像标签。记录标签可保护镜像免于默认的悬空镜像清理，`podman image prune --all` 仍可删除当前没有容器使用的回滚镜像。

### 迁移已有播报库

部署包含 `migrate_feed.ts` 的 Release 时，一键部署会在最终停机并备份状态之后读取候选配置。如果 `STATE_PATH` 指定的旧共享播报库存在，就为尚无独立库的订阅频道创建副本。已有独立库的频道直接沿用原文件。每个副本保留仓库基线、已见事件，以及属于该频道的即时待发项、汇总窗口和关联事件，并用 `VACUUM INTO` 重建，清除其他频道待发内容占用过的空闲页。迁移会预留临时空间，全部副本通过 `quick_check`、历史行数、频道归属及汇总事件关联校验后才开始发布。发布失败时，迁移会尝试撤回本次创建且仍属于本次迁移的文件，部署脚本会恢复切换前的状态。已移除频道的待发项、汇总窗口及关联事件，以及无法确定目标频道的待发项，仍保留在共享库。迁移日志记录各目标频道保留和跳过的汇总窗口及事件数量。

迁移期间须独占状态目录。部署持有锁，Bot 已停止，只有迁移容器挂载 `/state`。此时须保持其他 SQLite 连接关闭。

旧共享库的数据仍留在原路径，默认为 `~/.local/share/discord-bot/github-discord.sqlite3`。SQLite 只读打开 WAL 模式的源库时可能生成辅助文件。迁移关闭源库后会清理此次生成、没有写入 WAL 帧且复核时未变化的辅助文件。原有辅助文件会保留，复核发现文件变化时会跳过清理并告警。确认新版本播报正常且各频道已使用独立库后，可手工删除旧库，删除前必须另做备份。

## 安装与启动（手工备用方案）

手工部署仅作为应急备用，执行前必须经过用户同意。安装候选版本的配置和单元前，保留旧镜像及其 ID，并备份旧配置、单元和转发脚本，供回滚使用。

需要支持 Quadlet 的 rootless Podman、GitHub CLI、宿主机 `/usr/bin/node`、Magpie 和本机代理。镜像使用 Node.js 24。只在构建时使用宿主机网络访问依赖，服务运行时使用 `Network=none`。在目标主机的仓库根目录维护正式环境的 `./settings.json`，文件权限为 `0600`。将下面的版本号替换为要部署的 Release，并在同一个 Bash 脚本或子 shell 中运行。 [配置格式](../README.md#安装与配置)

```bash
set -euo pipefail
release_tag=v1.2.3
[[ "$release_tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]
release_ready=$(gh release view "$release_tag" --repo jwu/discord \
  --json isDraft,isPrerelease,publishedAt \
  --jq '(.isDraft == false and .isPrerelease == false and .publishedAt != null and .publishedAt != "")')
if [[ "$release_ready" != true ]]; then
  printf 'Release %s is not a published stable release\n' "$release_tag" >&2
  exit 1
fi

git fetch origin tag "$release_tag"
release_dir=$(mktemp -d)
git worktree add --detach "$release_dir" "refs/tags/$release_tag"
trap 'git worktree remove "$release_dir"' EXIT
release_image="localhost/discord-project-bot:$release_tag"

HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 \
http_proxy=http://127.0.0.1:7890 https_proxy=http://127.0.0.1:7890 \
  podman build --network=host --layers -t "$release_image" \
  -f "$release_dir/Containerfile" "$release_dir"

# 新镜像先完成 keep-id 初始化，正式容器在此期间继续运行。
podman run --rm --network none --userns keep-id --entrypoint /usr/bin/true "$release_image"

install -d -m 0700 ~/.config/discord-bot ~/.local/lib/discord-bot ~/.local/share/discord-bot
install -d -m 0755 ~/.config/systemd/user ~/.config/containers/systemd
install -m 0600 ./settings.json ~/.config/discord-bot/settings.json
install -m 0644 "$release_dir/deploy/egress-relay.mjs" ~/.local/lib/discord-bot/egress-relay.mjs
install -m 0644 "$release_dir/deploy/discord-bot-egress.service" ~/.config/systemd/user/
install -m 0644 "$release_dir/deploy/discord-bot.container" ~/.config/containers/systemd/
systemctl --user daemon-reload
podman tag "$release_image" localhost/discord-project-bot:local
```

Quadlet 把 `settings.json` 只读挂载到 `/run/discord-bot/settings.json`，容器用该文件启动。正式配置的 `DISCORD_MODEL_PROVIDER` 设为 `magpie`，`MAGPIE_BASE_URL` 设为 `http://127.0.0.1:3425/v1`。默认生产状态目录挂载到 `/state`，`STATE_PATH` 设为 `/state/github-discord.sqlite3`，`DISCORD_ASK_STATE_PATH` 设为 `/state/discord-ask.sqlite3`。启动日志应显示 Pi Durable 打开 `/state/discord-ask.messages.sqlite3`。普通 `.sqlite3` 后缀会替换为 `.messages.sqlite3`，其余文件名会追加 `.messages.sqlite3`。常规部署应配置基础路径，由程序派生运行文件名。显式配置以 `.messages.sqlite3` 结尾的路径会直接打开该文件，因此该路径必须指向新版问答库。`/state/custom` 与 `/state/custom.sqlite3` 都会得到 `/state/custom.messages.sqlite3`，请避免多个实例使用同一派生路径。把新库纳入备份和监控，旧库留在原路径以备回滚。

频道可用 `pollIntervalSeconds` 覆盖全局轮询间隔，并用 `events` 对象为指定类型设置定时汇总。更新配置后重启 Bot 即可应用。已有汇总窗口及待发摘要保存在对应频道的 `STATE_PATH` 派生文件中。即时批次在尚未发送或明确未送达时仍按事件时间过期，汇总事件只在入队时检查时效。切换播报模式后，待发事件沿用入队时的模式。 [频道订阅配置](configuration.md#频道订阅)

发送结果未知时，重试会使用原摘要和 nonce，去重保证限于 Discord 的 nonce 去重时间窗。若远端已接受消息、本地仍未确认，而且恢复重试时已超出去重时间窗，可能重复播报。 [状态与重启](configuration.md#状态与重启)

### 应急手工迁移

手工迁移只用于整套应急手工部署，执行前必须经过用户同意。禁止在运行一键部署之前手工迁移。

已经按频道存库的部署可直接沿用原文件。Bot 启动时会自动创建汇总窗口和事件表。全新部署直接进入启动步骤。

首次从共享播报库切换到按频道存库时，依次停掉旧 Bot、备份状态目录、复制播报库，再直接启动新版本。迁移过程中须独占状态目录，禁止重启旧 Bot。下面的命令从旧 `bot.env` 读取原频道 ID，确认新配置仍订阅该频道，然后用 `sqlite3` 的备份命令复制已见事件和待发队列。旧库保留在原路径。如果旧部署使用不同的配置或状态目录，按实际路径调整。

手工迁移后如果旧 Bot 又启动，按频道的迁移副本即作废。先备份该副本及其 SQLite 伴随文件，再删除它们。重新停掉旧 Bot，从最新状态备份并迁移。沿用过时的副本会漏掉旧 Bot 在迁移后写入的已见记录和发送确认，可能导致切换后重新入队或重试。

```bash
(
  set -euo pipefail
  legacy_channel_id=$(node -p 'require("node:util").parseEnv(require("node:fs").readFileSync(process.argv[1], "utf8")).DISCORD_CHANNEL_ID' "$HOME/.config/discord-bot/bot.env")
  [[ "$legacy_channel_id" =~ ^[0-9]{17,20}$ ]]
  node -e 'if (!Object.hasOwn(require("./settings.json").DISCORD_CHANNEL_REPOS, process.argv[1])) process.exit(1)' "$legacy_channel_id"
  state_dir="$HOME/.local/share/discord-bot"
  old_feed="$state_dir/github-discord.sqlite3"
  channel_feed="$state_dir/github-discord.$legacy_channel_id.sqlite3"
  test -f "$old_feed"
  test ! -e "$channel_feed"
  command -v sqlite3 >/dev/null
  umask 077
  systemctl --user stop discord-bot.service
  backup_dir=$(mktemp -d "${state_dir%/*}/discord-bot-backup.XXXXXX")
  cp -a -- "$state_dir" "$backup_dir/state"
  printf '状态备份目录：%s\n' "$backup_dir/state"
  migration_dir=$(mktemp -d "$state_dir/.feed-migration.XXXXXX")
  trap 'rm -f -- "$migration_dir"/feed.sqlite3{,-wal,-shm,-journal}; rmdir -- "$migration_dir"' EXIT
  (cd "$migration_dir" && sqlite3 -readonly "$old_feed" '.backup feed.sqlite3')
  [[ "$(sqlite3 "$migration_dir/feed.sqlite3" 'PRAGMA journal_mode=DELETE; PRAGMA quick_check;')" == $'delete\nok' ]]
  ln -T -- "$migration_dir/feed.sqlite3" "$channel_feed"
)
```

需要回滚时，先停掉新版本，备份并删除迁移副本及其 SQLite 伴随文件，再用停机时的备份替换整个状态目录。恢复旧镜像、配置、单元和转发脚本后，执行 `systemctl --user daemon-reload`。如果候选版本改动过出口单元或转发脚本，先执行 `systemctl --user restart discord-bot-egress.service`，并用 `systemctl --user is-active discord-bot-egress.service` 确认它处于 `active` 状态。随后启动旧 Bot 并确认就绪。

还原备份会丢弃新版本后来写入的状态，已发送的播报可能再次入队或重试。Discord 仅在有限的时间内按相同 nonce 去重，超出该窗口或重发使用不同 nonce 时，用户可能收到重复播报。

### 启动正式服务

手工部署仅作为应急备用，执行前必须经过用户同意。

如果该 Release 更新了出口服务或转发脚本，先运行 `systemctl --user restart discord-bot-egress.service`。随后直接启动新版本并查看日志。

```sh
systemctl --user restart discord-bot.service
journalctl --user -u discord-bot.service -f
```

Quadlet 配置随用户的 `default.target` 启动。要在主机重启后无需登录即可启动，需要该用户的 systemd linger，以及 Magpie 和代理也随主机启动。

手工修改正式配置仅作为应急备用，执行前必须经过用户同意。从仓库根目录运行 `install -m 0600 ./settings.json ~/.config/discord-bot/settings.json`，再重启 Bot。此操作沿用当前正式版本的镜像。

### 关闭与播报重试

Bot 收到停止信号后会中止轮询和问答，最多等待问答处理 5 秒，再关闭播报库、Pi Durable 和 Discord 客户端。关闭播报库前会尝试补写内存中已知的发送结果。若清理超过 10 秒，进程会强制退出。

结果未知的批次会保留原 nonce。该频道这一轮处理完成后，将下一次轮询安排到至多 60 秒后，即使该频道暂停了新播报。本轮其他生成和发送耗时也计入，实际重发不保证在未知结果产生后 60 秒内发生。Discord 仅在最近几分钟内按 nonce 去重。停机、限流或上游请求延迟导致重试超出该窗口时，已受理的播报可能重复。服务重启时不会查询 Discord 历史来对账。

## 验收

- 用 `podman inspect discord-project-bot` 确认网络模式为 `none`，并验证容器没有到宿主机、局域网或 Tailscale 的直接网络路由。
- 验证出口只接收 Discord REST、Discord Gateway 和 GitHub API 的目标地址。验证 Magpie 模型接口可用以及管理接口拒绝访问。
- 在已订阅频道及其线程中 @ Bot 提问，然后关闭回复提醒并直接回复 Bot 的答案，确认都在原频道或线程收到回答。确认未订阅频道中的 @ 保持静默。
- 首轮初始化的仓库只记录基线，之后发现新事件才播报。配置了定时汇总的频道应在到期后的轮询中收到合并摘要。重启后检查汇总窗口和播报去重，并回复重启前的 Bot 消息验证续聊。
