# GitHub 项目动态 Bot

一个 Node.js 进程运行 Discord Bot 和 Pi Durable。每个项目频道可以订阅一批 GitHub 仓库，Bot 即时播报或定时汇总这些仓库的新事件。频道成员可以 @ Bot 查询同一批仓库的近期动态，也可以直接回复 Bot 的消息继续提问。问答从当前频道或线程的回复链获取上下文。

## 开发运行

需要 Node.js 24+。`npm start` 直接运行 TypeScript 入口，无需预编译。在 Discord Developer Portal 创建应用，用 `bot` 安装范围将它加入服务器。在 **Bot > Privileged Gateway Intents** 中开启 **Message Content Intent**。给 Bot 授予 **View Channel**、**Send Messages**、**Read Message History** 和 **Send Messages in Threads** 权限。开启 Discord 开发者模式后，复制服务器和频道的 ID。 [Discord Developer Portal](https://discord.com/developers/applications)

仓库根目录的 `./settings.test.json` 用于测试，`./settings.json` 用于正式部署。部署脚本会把正式配置安装到目标主机的 `~/.config/discord-bot/settings.json`。两份文件各自包含凭据和运行设置，并由 Git 忽略。下面是采用容器状态路径的配置示例。实际运行时，将 Token 和 Discord ID 换成实际值，并把文件权限设为 `0600`。

```json
{
  "DISCORD_BOT_TOKEN": "填写 Bot Token",
  "DISCORD_GUILD_ID": "123456789012345678",
  "DISCORD_CHANNEL_REPOS": {
    "123456789012345679": {
      "repos": ["jwu/discord-bot-sandbox", "cli/cli"],
      "events": { "push": null, "issues": 3600 },
      "pollIntervalSeconds": 60
    },
    "123456789012345680": ["cli/cli", "astral-sh/uv"]
  },
  "DISCORD_ASK_CHANNELS": ["123456789012345681"],
  "DISCORD_MODEL_PROVIDER": "magpie",
  "POLL_INTERVAL_SECONDS": 300,
  "STATE_PATH": "/state/github-discord.sqlite3",
  "DISCORD_ASK_STATE_PATH": "/state/discord-ask.sqlite3"
}
```

本地运行时，把 `./settings.test.json` 里的两个状态路径分别设为 `./github-discord-test.sqlite3` 和 `./discord-ask-test.sqlite3`。

```sh
npm ci
npm start -- ./settings.test.json
```

示例使用本机 Magpie，默认地址为 `http://127.0.0.1:3425/v1`，默认模型为 `group/workhorse`。请先启动 Magpie。使用 OpenAI 直连时，把 `DISCORD_MODEL_PROVIDER` 设为 `openai` 并提供 `OPENAI_API_KEY`。

启动后，Bot 会立即轮询所有订阅频道。在订阅频道可以发送「@Bot 最近有哪些 PR 关闭了？」。直接回复 Bot 的答案即可续聊，关闭回复提醒也能触发。仓库首次轮询只记录基线，后续发现的新事件才会播报。

| 可选配置 | 用途 |
| --- | --- |
| `GITHUB_TOKEN` | 提高 GitHub 请求额度，或读取凭据有权访问的仓库。频道成员可以通过播报和提问看到该频道订阅的仓库动态。 |
| `GITHUB_FEEDBACK_TOKEN` | 启用 Bot 改进建议。为反馈目标仓库创建独立于 `GITHUB_TOKEN` 的细粒度个人访问令牌，并授予 **Issues: Read and write**。 |
| `GITHUB_FEEDBACK_REPO` | 可选的反馈目标仓库，格式为 `owner/repo`，默认使用 Bot 源码仓库 `jwu/discord`。填写时须同时设置 `GITHUB_FEEDBACK_TOKEN`。 |
| `POLL_INTERVAL_SECONDS` | 频道播报轮询的默认间隔，默认 300 秒。设为 60 到 2147483 之间的 JSON 整数。 |
| `ANNOUNCEMENT_MAX_AGE_MINUTES` | 播报事件年龄上限，单位为分钟，默认 60。入队时适用于所有类型，即时待发批次在发送结果仍可确定为未送达时也会检查。 |
| `STATE_PATH` | 播报 SQLite 的基础路径，默认 `github-discord.sqlite3`。每个频道的文件名会加入频道 ID。 |
| `DISCORD_ASK_STATE_PATH` | Pi Durable 的 SQLite 路径，默认配置值 `discord-ask.sqlite3`。`:memory:` 使用内存库。已有 `.messages.sqlite3` 后缀时直接使用，末尾是 `.sqlite3` 时替换为 `.messages.sqlite3`，其余路径追加 `.messages.sqlite3`。 |
| `DISCORD_MODEL_PROVIDER` | 三种用途共用的模型服务，支持 `openai` 或 `magpie`，默认 `openai`。 |
| `DISCORD_ASK_MODEL` | 问答模型 ID。OpenAI 默认 `gpt-5-mini`，Magpie 默认 `group/workhorse`。 |
| `DISCORD_ANNOUNCE_MODEL` | 即时播报模型 ID，省略或留空时使用解析后的问答模型。 |
| `DISCORD_DIGEST_MODEL` | 定时汇总模型 ID，省略或留空时使用解析后的问答模型。 |
| `MAGPIE_BASE_URL` | Magpie 的 Chat Completions API 地址，默认 `http://127.0.0.1:3425/v1`。 |
| `MAGPIE_API_KEY` | Magpie 接口凭据。本机默认值为 `magpie`，受保护的独立入口可显式配置。 |
| `MAGPIE_ALLOW_UNLISTED_MODEL` | 可设为 `true`，允许使用三项模型配置中显式填写且 Magpie 可按 ID 请求的模型，即使 `/v1/models` 未列出该 ID。 |

启动时会验证并打印各用途实际使用的模型 ID。Magpie 启动校验只读取一次模型目录。候选镜像的离线配置检查只验证模型 ID 格式。运行时失败会由当前模型的重试和待发机制处理。

仓库问答、普通问答、即时播报和定时汇总各有独立的提示词。提示词随镜像发布，修改后需要发新 Release。启动及候选镜像的离线配置检查都会验证四个文件可读且非空，启动日志会记录各文件的 SHA-256。安全和事实护栏由代码固定追加到每份提示词之后。 [仓库问答](prompts/ask.md) · [普通问答](prompts/ask-general.md) · [即时播报](prompts/announce.md) · [定时汇总](prompts/digest.md)

播报每轮读取到期频道所订阅仓库的最近 100 条 GitHub Events，问答读取最近 30 条。高频仓库或长时间停机可能超出这个窗口，事件到达也可能延迟。问题和相关事件会发送给模型服务。 [GitHub Events API](https://docs.github.com/en/rest/activity/events#list-repository-events)

## 频道订阅

在 `settings.json` 的 `DISCORD_CHANNEL_REPOS` 中，键是同一服务器内的 Discord 频道 ID。值可以是 `owner/repo` 数组，也可以是包含 `repos` 以及可选 `events` 和 `pollIntervalSeconds` 的订阅对象。正式部署由 Quadlet 只读挂载对应的 `settings.json`。

`pollIntervalSeconds` 为频道设置独立的轮询间隔，取值为 60 到 2147483 之间的 JSON 整数。省略该字段、使用仓库数组或沿用 `DISCORD_CHANNEL_ID` 与 `GITHUB_REPOS` 的环境变量写法时，频道使用全局 `POLL_INTERVAL_SECONDS`。每个频道从本轮处理完成时开始计时。

同一个仓库可以出现在多个频道的订阅中。Bot 合并同一轮到期的频道，共享仓库在该轮只拉取一次。各频道独立判断哪些事件需要播报。频道首次订阅仓库时先建立基线。

问答在已订阅的频道、仅问答频道及其下属线程触发。线程沿用父频道的配置，回答发送到提问所在的频道或线程。Forum 和 Media 父频道无法配置为这两类频道，因此它们下属的帖子线程也不在问答范围内。

每个频道使用独立的播报 SQLite 文件。例如，`STATE_PATH` 是 `github-discord.sqlite3` 时，频道 `123456789012345680` 使用 `github-discord.123456789012345680.sqlite3`。从旧共享播报库升级时，一键部署会在最终停机并完成状态备份后自动迁移，以沿用已见事件和本频道的待发数据。 [自动迁移](docs/container-deployment.md#迁移已有播报库)

每条提问使用独立会话，最多读取同一频道或线程内最近 8 条回复链消息。订阅频道回答中的项目事实以最新 GitHub 快照或成功的问答工具结果为依据。为私有仓库配置订阅时，频道的访问权限决定谁能看到播报和回答。

### 仅问答频道

在顶层添加 `"DISCORD_ASK_CHANNELS": ["1567006819166068801"]`。列表中的频道 ID 须为字符串，并且和仓库订阅频道分开。要在线程里启用仅问答，请填写父频道 ID，线程会继承父频道配置。Bot 只在消息正文显式 @ 它时答复，回复自带的提醒不会触发。带 @ 的回复可以沿用回复链。仅问答频道支持普通对话，无仓库订阅、GitHub 查询或自动播报。

只使用仅问答频道时，可省略 `DISCORD_CHANNEL_REPOS` 和 `STATE_PATH`。容器部署仍需提供 `/state/` 下的 `DISCORD_ASK_STATE_PATH`。v0.1.1 会拒绝 `DISCORD_ASK_CHANNELS` 字段，请将包含该字段的配置配对支持它的稳定 Release。一键回滚会使用保存的旧镜像与对应配置。

### Bot 改进建议

设置 `GITHUB_FEEDBACK_TOKEN` 后，Bot 会在仓库订阅频道、仅问答频道及其线程收集改进建议。成员在消息正文里显式 @ Bot 后，可以直接写「以后播报把版本号放到第一行就好了」。普通提问继续由问答流程处理。直接回复可核实的版本播报并指出具体遗漏时，Bot 会核对发布说明、补充详情并建单。这类回复也支持关闭 Discord 回复提醒。

识别为改进建议后，Bot 会用 `[用户反馈] ` 加建议摘要作为 Issue 标题，正文列出消息所在的 Discord 频道名、发送者的 Discord 用户名和当前消息中的建议。线程位置显示为 `父频道 / 线程`，缺失或不宜共享的名称会用 `未知父频道` 或 `未知线程` 代替。这些信息会提交到 `jwu/discord`，也可设置 `GITHUB_FEEDBACK_REPO` 指定其他仓库。目标仓库公开时，任何人都可以看到这些信息。分类使用问答模型，只读取当前消息的片段。Bot 会回复 Issue 链接，若未能确认写入结果，则提示查看反馈仓库。版本播报反馈会把核对结果回复到原 Discord 频道。Bot 仅为可匿名核实的 Release 建单，正文使用该 Release 的公开内容和可交叉核实的播报细节。无法证明可公开的 Discord 原文与链接会留在原频道。原提交者可以直接回复建单回执，指出需要补齐的上下文，Bot 会复核并补充同一张 Issue 的正文。无法验证归属的旧回执会收到可手动粘贴的草稿。反馈写入记录保存在消息 SQLite 库里，同一 Discord 消息跨重启最多尝试写入一次。启动和离线配置检查都会验证配置格式与提示词文件。 [默认反馈仓库](https://github.com/jwu/discord/issues) · [反馈分类提示词](prompts/feedback.md)

### 播报事件

在频道订阅里设置 `events`，选择要播报的事件类型。数组中的类型即时推送。对象中的键是事件类型，值为 `null` 时即时推送，为 60 到 2147483 之间的 JSON 整数时按该秒数定时汇总。两种写法都只订阅列出的类型。

```json
{
  "DISCORD_CHANNEL_REPOS": {
    "123456789012345679": {
      "repos": ["cli/cli", "astral-sh/uv"],
      "events": { "push": null, "issues": 3600 },
      "pollIntervalSeconds": 120
    },
    "123456789012345680": {
      "repos": ["cli/cli", "nodejs/node"],
      "events": ["push", "release"]
    }
  }
}
```

| 事件类型 | 播报内容 |
| --- | --- |
| `push` | GitHub 推送事件。一次推送可包含多个 commit，摘要附提交或比较链接。 |
| `issues` | Issue 新建、重开、关闭。 |
| `pull_request` | PR 新建、重开、关闭。事件明确标记已合并时，摘要会注明。 |
| `release` | GitHub Release 或预发行版本发布。 |
| `issue_comment` | Issue 或 PR 讨论区新增评论。 |
| `pull_request_review_comment` | PR diff 上新增行内评论。 |
| `commit_comment` | commit 上新增评论。 |

省略 `events` 或沿用仓库数组时，默认即时播报 Push、Issue、PR 和 Release。通过 `events` 单独启用评论后，播报会使用 GitHub 提供的评论内容和原文链接。设为 `[]` 或 `{}` 可暂停新播报，仍可 @ Bot 查询订阅仓库。

定时汇总按频道和事件类型独立计时。第一条待发事件入队时开启窗口。该频道的轮询开始处理时会冻结到期的窗口，将其中跨仓库的事件合并为一条摘要。当轮新发现的事件进入下一个窗口。频道仍按 `pollIntervalSeconds` 拉取。按配置的计时，首条事件最多等待汇总间隔加一个频道轮询间隔。轮询从上轮处理完成时开始计时，实际送达还受拉取、生成、发送和重试耗时影响。

每个窗口向模型提供按事件时间取最近 50 条的明细，其余事件仅提供按仓库汇总的数量和代表链接。Bot 在摘要正文后附上固定页脚，列出省略的事件总数、最多 10 个仓库的计数和代表链接，以及剩余仓库数。模型指令要求按仓库归类并控制在 1500 字符以内。Bot 在 1900 字符的发送上限内为页脚预留空间，只截断正文。成功发送后，整个窗口的事件均计为已处理。

入队时以 GitHub 事件的 `created_at` 判断时效。超过 `ANNOUNCEMENT_MAX_AGE_MINUTES` 或缺少有效时间的事件只记为已见。从未尝试发送或明确未送达的即时批次每轮重新检查时效，有剩余事件时按需重新生成摘要。定时汇总的事件只在入队时检查时效。事件类型切换即时和汇总后，待发事件各自沿用入队时的模式，已有汇总窗口保留原到期时间，新事件按切换后的模式入队。较短的时效会略过更多延迟到达的 GitHub 事件。 [GitHub Events API](https://docs.github.com/en/rest/activity/events#list-repository-events)

每个即时播报批次和定时汇总窗口都从空模型上下文开始。即时键是 `announce:batch:<批次 ID>:<attempt>`，批次 ID 的计算包含频道。汇总键是 `digest:<频道 ID>:<窗口批次 ID>:<attempt>`，窗口批次 ID 随窗口的事件集合变化。

Bot 在提交生成请求前记录开始时间，正文保存或该次生成结算时清除。等待超时、断连或重启后，Bot 用原会话和 request ID 续等，同一批的事件保留到结果确定。若这时按时效或订阅裁剪了部分事件，Bot 丢弃原正文，用新批次 ID 生成剩余事件的摘要。裁剪后没有剩余事件时直接删除批次。事件集完整但生成失败或没有可用正文时，Bot 递增 `attempt` 并开新会话。

生成满 30 分钟后，Bot 先只读查询原提交。已经落盘的正文仍按当前事件集判断是否复用。原提交仍在运行时才请求中止，确认空闲后再次查询，以取回中止前刚落盘的正文。查询或中止失败时保留原批次，在下一轮再试。

每个频道的即时和汇总共享单轮 90 秒生成预算。恢复队列最多占用 60 秒，每项最多 30 秒，涵盖续等、到期检查、中止及复查。未用的预算留给首次或替换生成。两类未结算批次按持久化的开始时间从早到晚处理。超时或未能确认中止的批次保留原事件和会话，下一轮放到恢复队尾。重启后重新从持久化的开始时间排序。

恢复等待耗尽配额时，Bot 额外用一个 1 秒的只读窗口检查已经落盘的结果。截止后停止开始新的查询。因预算推迟的首次生成和替换生成优先于之后的新批次。发送仍按仓库和汇总事件类型各自的队列顺序进行。存在待恢复或推迟到下一轮的生成时，每轮完成后至多等待 60 秒安排下一轮。

首次切换到一次性会话时，旧播报库没有记录模型提交时间，升级后的开始时间字段为空。旧会话已生成但尚未保存的摘要，需要在对应批次仍有效时在新会话生成一次。30 分钟从升级后首次记录生成开始时计算。旧正文只有写进播报库后才会进入发送流程，已保存且事件集相同的摘要继续使用原文和原 nonce。对于新会话，若进程在模型结果提交前中断，Pi Durable 恢复同一笔提交时可能重新调用同一个模型。

## 测试环境联调

测试和正式实例共用同一个 Discord 应用和 `DISCORD_BOT_TOKEN`。把应用分别安装到两个服务器，两份 `settings.json` 各自配置自己的 `DISCORD_GUILD_ID`、频道订阅和 SQLite 路径。测试实例订阅 `jwu/discord-bot-sandbox`。

并行联调时，两个实例都要运行带服务器过滤的版本。每个实例只在自己的服务器响应。从仓库根目录用 `npm start -- ./settings.test.json` 启动一个测试实例，然后在测试和正式频道各 @ Bot 提问一次，确认每个频道只收到一次回复。测试实例完成首轮 GitHub 轮询后，可以向沙盒推送提交验证播报。

## 状态与重启

升级后，Pi Durable 默认使用 `discord-ask.messages.sqlite3`，启动日志会显示实际路径。`/state/custom` 和 `/state/custom.sqlite3` 都会解析到 `/state/custom.messages.sqlite3`，请为不同实例选择不同的派生路径。常规部署应配置基础路径，由程序派生运行文件名。仅在明确选择新版问答库时，才把 `DISCORD_ASK_STATE_PATH` 显式设为以 `.messages.sqlite3` 结尾的路径。把新库纳入备份和监控，旧会话库保存在原路径以备回滚。续聊从 Discord 回复链获取上下文。每份状态只由一个 Bot 实例写入。

待播报事件、汇总窗口的到期时间和生成后的摘要都会落盘。单次发送最多等待 30 秒。成功后删除待发批次，播报库仍打开时也会处理晚到的结果。若本地暂时无法写入，Bot 会在内存中记住已知结果，在后续轮询和正常关闭时重试写入。已确认送达的批次在进程内不会再次发送。

超时、取消、网络错误或 5xx 会使结果未知。结果未知的批次会保留原事件、摘要和 Discord 消息 nonce，按原样重试。该频道这一轮处理完成后，将下一次轮询安排到至多 60 秒后；同一轮的其他仓库拉取、生成和发送都会计入本轮耗时。这个间隔从处理完成时开始计算，不是从发送结果未知时开始，因此不能保证未知结果在 60 秒内重发。下一轮会重新拉取该频道订阅的仓库，计入 GitHub API 请求额度。最终收到明确拒绝的 4xx，且此前没有其他结果未知的尝试时，批次按尚未尝试发送处理。后续收到的 4xx 无法确认此前未知的尝试。

订阅被移除时，Bot 会从尚未尝试发送或明确未送达的批次中滤掉相应事件。有剩余事件的汇总窗口沿用原到期时间。暂停期间仍会重试结果未知的批次，其余批次留待恢复订阅后再过滤和发送，即时批次在暂停期间整批过期后会删除。

重试的去重保证限于 Discord 的 nonce 去重时间窗。若 Discord 已接受消息、本地仍未确认，且恢复重试时已超出去重时间窗，可能重复播报。Pi Durable 按消息 ID 对同一提问去重。重启时尚未发送的 Discord 问答回复不会自动补发。

每次播报生成尝试都会持久化一个会话和索引项。使用 Pi Durable 1.6.1 和模拟模型各生成 100 批时，8 条事件的即时批次约增加 10 KiB，50 条事件的汇总批次约增加 25 KiB。每千批约为 10 到 25 MiB，实际增长随事件字段、摘要和额外生成次数变化。旧的长期播报会话也会保存在库里。Pi Durable 1.6.1 缺少逐会话删除或归档的公开接口，因此整库保留。

需要释放在线空间时，可正常停机后归档整个 Durable 库。用启动日志里的 `Pi Durable SQLite 路径为` 找到实际库文件。在默认容器部署中，容器的 `/state/` 对应宿主机的 `~/.local/share/discord-bot/`。停机后逐一检查所有频道的播报 SQLite 库，用只读连接执行以下查询。它检查的是已开始且正文尚未保存的模型生成。Discord 消息的发送状态由 `nonce` 单独记录，已保存的正文还可以从频道播报库重试发送。

```sql
SELECT id FROM pending_announcements WHERE generation_started_at IS NOT NULL AND content IS NULL;
SELECT id FROM digest_windows WHERE generation_started_at IS NOT NULL AND content IS NULL;
```

只有所有频道库的两条查询均成功且无结果，才可从在线路径移出 Durable 库及所有存在的配套文件，包括 `-wal`、`-shm` 和 `-journal`。备份并归档后重启，Bot 会创建新库，问答和播报的会话历史及 Durable 去重记录从空记录开始。各频道的播报 SQLite 库继续保存已见事件、待发队列和已生成的摘要。

用 `npm run typecheck` 运行严格类型检查。用 `npm test` 离线验证旧库兼容、播报补发、频道订阅与轮询调度、汇总窗口与会话隔离、问答持久化。

## 部署

测试服验收通过后发布稳定 Release，再由部署人员运行 `npm run deploy -- vX.Y.Z`。[从 Mac 一键部署](docs/container-deployment.md#从-mac-一键部署) · [正式发布与容器部署](docs/container-deployment.md#正式发布门槛) · [网络与权限边界](docs/deployment-security.md)
