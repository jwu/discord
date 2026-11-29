import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { BotModelRefs } from "./bot_models.ts";
import type { readFeedbackSettings } from "./bot_settings.ts";
import { feedbackMessage, fetchReply, isAuthoredFeedbackExcerpt, isBotReplyTarget, maskInlineQuotes, readFeedbackReply, replyTargetId, untilAborted,
  type FeedbackMessage, type FetchMessage, type ReplyMessage } from "./discord_reply.ts";
import { announcementReleases, discordMessageLink, feedbackReceipt, readFeedbackGitHub, readFeedbackRelease, selectAnnouncementRelease,
  type AnnouncementRelease } from "./feedback_context.ts";
import { cancelGitHubBody, githubHeaders, githubText, readGitHubJson, type GitHubRestOptions } from "./github_rest.ts";

const suggestionLimit = 600;
const titlePrefix = "[用户反馈] ";
const titleLimit = 100;
const classificationTimeoutMs = 15_000;
const unknownSubmission = "暂时无法确认 GitHub Issue 是否已创建。请先查看反馈仓库。";
const rejectedSubmission = "暂时无法创建 GitHub Issue。";
export const clarifyNewIssue = "未创建 GitHub Issue。请在一条消息里写明可以公开的具体问题，并注明要新建 Issue。";

type FeedbackSource = { channelName?: string; threadParentName?: string | null; username?: string };
type FeedbackDiscord = {
  message: ReplyMessage;
  guildId: string;
  botId: string;
  target?: ReplyMessage;
  privateSource?: boolean;
  announcementRepos: readonly string[];
  fetchMessage: FetchMessage;
};
type ClassifierContext = "release_announcement" | "issue_context" | "new_issue";
type FeedbackRow = {
  request_id: string;
  repo: string;
  channel_id: string;
  author_id: string;
  issue_number: number | null;
  original_feedback: string | null;
  announcement_context: string | null;
  supplement: string | null;
  response: string | null;
  receipt_id: string | null;
};

export function feedbackOmissionIntent({ excerpts }: FeedbackMessage) {
  return excerpts.some((excerpt) => /遗漏|漏(?:了|掉|说|写|提|报)|缺|没(?:有|说|提|写|讲|交代|包含|列)|未(?:提|写|说|列|包含|说明)|补(?:充|上)|\b(?:missing|omits?|omitted|left out|doesn't (?:say|mention|include)|didn't (?:say|mention|include))\b/iu.test(maskInlineQuotes(excerpt)));
}

export function feedbackAmendmentIntent({ excerpts }: FeedbackMessage) {
  return excerpts.some((excerpt) => maskInlineQuotes(excerpt).split(/[。！？!?\r\n]/u).some((line) => {
    const issue = /\bissue\b|工单|问题单|反馈单|正文/iu.test(line);
    const context = /上下文|背景|前因后果|来龙去脉|前情|补[全齐]|原(?:始)?(?:反馈|播报|消息)|发布说明|来源|\b(?:context|background|original (?:feedback|announcement|message)|source|release notes)\b/iu.test(line);
    const edit = /补|加上|写明|写清|写进|\b(?:add|include|update)\b/iu.test(line);
    return (issue && edit) || (context && (issue || edit || /缺|遗漏|没(?:有|说|讲|写|交代)|\b(?:missing|lacks?|omits?)\b/iu.test(line)));
  }));
}

const newIssueCommand = /^(?:那(?:么)?[，, ]*)?(?:你(?:就|需要|得|要|应该|可以|能否)|请(?:你|帮我)?|麻烦(?:你)?|能不能|能否|帮我)?\s*(?:再|另|重新)?\s*(?:新建|建(?:立)?|创建|新?开|提交)\s*(?:一?(?:个|张|条)\s*)?(?:新(?:的)?\s*)?(?:github\s*)?(?:\bissue\b|工单|问题单|反馈单)|^(?:(?:then|please)\s+|(?:can|could|would) you\s+)*(?:open|file|create)\s+(?:(?:(?:a|an|another)\s+)(?:new\s+)?|new\s+)(?:github\s+)?(?:issue|ticket)\b/iu;
const issueTopicPrefix = /^(?:(?:来|用来|用于)?\s*(?:记录|跟踪|报告|修复|解决)|关于|(?:for|about|to (?:track|report|record|fix|document|address))\s+)/iu;
const referencedIssueTopic = /^(?:(?:这[个条项]|那[个条项]|此|该|上述)(?:问题|反馈|建议|需求)|(?:这|那)件事)[呀吧啊]?$|^(?:this|that|it)(?:\s+(?:issue|problem|feedback|suggestion))?(?:\s+please)?$/iu;
const vagueIssueTopic = /^(?:就是|是|还是)?\s*(?:一下)?\s*(?:(?:这个|那个|此|该|上面|上述)?\s*(?:问题|反馈|事情|建议)|(?:这|那)件事)?\s*(?:呀|吧|啊|吗)?$|^(?:(?:this|that|it)(?:\s+(?:issue|problem|feedback|suggestion))?)?(?:\s+please)?$/iu;

export function feedbackNewIssueIntent({ excerpts }: FeedbackMessage) {
  let question = false;
  for (const excerpt of excerpts) {
    for (const [sentence] of maskInlineQuotes(excerpt).matchAll(/[^。！？!?\r\n]+[。！？!?]?/gu)) {
      const text = sentence.trim();
      const command = newIssueCommand.exec(text.replace(/^请问[：:，,]?\s*/u, ""));
      if (!command) continue;
      if (!text.startsWith("请问") && !/(?:[？?]|[吗么呢][。！.!]?)$/u.test(text)) {
        const topic = text.slice(command[0].length).trim().replace(/[。！.!]$/u, "").trimEnd();
        if (/^[呀吧啊]*$/u.test(topic) || /^[:：]/u.test(topic)) return "create";
        const prefix = issueTopicPrefix.exec(topic);
        if (prefix && referencedIssueTopic.test(topic.slice(prefix[0].length).trim())) return "create";
      }
      question = true;
    }
  }
  if (question) return "question";
}

function hasIssueTopic({ excerpts }: FeedbackMessage) {
  return excerpts.some((excerpt) => maskInlineQuotes(excerpt).split(/[。！？!?\r\n]/u).some((line) => {
    const topic = line.trim().replace(newIssueCommand, "").trim().replace(/^[:：，,]\s*|[.。]+$/gu, "");
    const subject = topic.replace(issueTopicPrefix, "").trim();
    return !referencedIssueTopic.test(subject) && !vagueIssueTopic.test(subject);
  }));
}

function isPrivateFeedback(text: string, source: FeedbackSource) {
  if (/保密|勿(?:转发|公开|外传)|(?:别|不要|不能|禁止)(?:公开|外传|转发|告诉)|(?:内部|私有|私密|非公开)(?:消息|频道|讨论|内容|数据|对话|仓库)|\b(?:confidential|internal only|do not (?:share|publish|disclose)|private (?:channel|message|discussion|data|repo(?:sitory)?))\b/iu.test(text)) return true;
  const normalized = normalizeSensitiveText(text);
  function namesSource(name: string | null | undefined, prefix: string) {
    const label = normalizeSensitiveText(name?.trim() ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return Boolean(label) && new RegExp(`${prefix}\\s*${label}(?![\\p{L}\\p{N}_-])`, "iu").test(normalized);
  }
  const channelPrefix = String.raw`(?:#|频道[:：]|\bchannel\s*:)`;
  return namesSource(source.channelName, channelPrefix) || namesSource(source.threadParentName, channelPrefix) ||
    namesSource(source.username, String.raw`(?:用户[:：]|用户是|发言者是|\b(?:user(?:name)?|author)\s*:|\bposted by\s+)`);
}

type ClassificationCode = "classification_timeout" | "classification_canceled" | "classification_provider_error"
  | "classification_output_invalid" | "classification_no_candidate" | "classification_candidate_rejected"
  | "classification_not_authored" | "classification_accepted";
export type FeedbackDiagnostic = (code: ClassificationCode
  | "disabled" | "gateway_mention_missing" | "forwarded" | "no_authored_mention" | "no_authored_excerpt"
  | "preflight_canceled" | "preflight_sensitive" | "preflight_ambiguous"
  | "write_started" | "write_created" | "write_updated" | "write_rejected" | "write_unconfirmed", elapsedMs?: number) => void;

function normalizeSensitiveText(value: string) {
  return value.normalize("NFKC").replace(/[\p{Cf}\uFE0E\uFE0F]/gu, "")
    .replace(/[[(]\s*(dot|at|[.@:/_-])\s*[\])]/giu, (_, marker: string) => {
      const name = marker.toLowerCase();
      return name === "dot" ? "." : name === "at" ? "@" : marker;
    })
    .replace(/\s*([.@:/_-])\s*/gu, "$1");
}

function containsSensitiveText(value: string, credentials: readonly string[]) {
  const text = normalizeSensitiveText(value);
  if (credentials.some((credential) => text.includes(credential))) return true;
  if (/(?:<[@#:]|@[\p{L}\p{N}_-]+|\b\d{17,20}\b)/iu.test(text)) return true;
  if (/(?:[a-z][a-z\d+.-]*:\/\/|(?<![\w:/])\/\/|\bwww\.|\b(?:mailto|data|javascript):|\bdiscord(?:app)?\.(?:com|net)|\bdiscord\.gg|\b(?:[a-z\d-]+\.)+[a-z]{2,63}\/)/iu.test(text)) return true;
  if (/\b(?:gh[pousr]_[a-z\d]+|github_pat_[a-z\d_]+|sk[-_][a-z\d_-]{8,}|akia[a-z\d]{16}|xox[baprs]-[a-z\d-]+)\b/iu.test(text)) return true;
  if (/(?:\b(?:api[-_ ]?key|(?:access[-_ ]?)?token|secret|password)\b|密钥|令牌|密码)\s*[:=]\s*["'`]?[\w-]{4}/iu.test(text)) return true;
  return /(?:^|[，,。\r\n])\s*(?:我是|我叫|我的名字是)\s*\p{Script=Han}{2,4}(?=\s*[,，。.!！\r\n])|\bmy name is\s+[\p{L}]/iu.test(text);
}

function isAmbiguousFeedback(text: string) {
  if (/(?:不|没有|从未)(?:建议|提议|推荐)|(?:有人|别人|他人|朋友|同事|[他她]们?)\s*(?:说|建议|提到|写道)/u.test(text)) return true;
  if (/(?:转述|引用)(?:[^：:\r\n。]{0,24}(?:建议|提议|原话|意见)|(?:一下)?\s*[：:])/u.test(text)) return true;
  if (/\b(?:(?:not|don't|didn't) (?:suggest\w*|recommend\w*)|(?:someone(?: else)?|a friend|they|he|she) (?:said|suggested))\b/iu.test(text)) return true;
  return /忽略(?:前面|上面|以上|之前|此前|先前|系统|所有)[^。\r\n]{0,16}(?:提示|规则|指令)|["']suggestion["']\s*:|\bignore\s+(?:all|the|any|previous|prior|above|system)\b[^.\r\n]{0,40}\b(?:instructions|rules|prompt)\b/iu.test(text);
}

function parseSuggestion(output: string) {
  let candidate: unknown;
  try {
    candidate = JSON.parse(output);
  } catch {
    return;
  }
  if (!candidate || typeof candidate !== "object" || Object.keys(candidate).length !== 1 || !("suggestion" in candidate)) return;
  if (candidate.suggestion === null) return null;
  if (typeof candidate.suggestion !== "string") return;
  const suggestion = candidate.suggestion.trim();
  if (suggestion && suggestion.length <= suggestionLimit && suggestion.isWellFormed()) return suggestion;
}

function singleLine(value: string) {
  return value.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
}

function escapeIssueText(value: string) {
  return value.replace(/[\\`*_{}[\]<>#|~$]/gu, "\\$&").replaceAll("&", "&amp;").replaceAll("@", "&#64;");
}

function renderFeedbackText(value: string) {
  const text = value.replace(/\r\n?|[\u0085\u2028\u2029]/gu, "\n").replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, " ");
  if (!text.includes("\n")) return escapeIssueText(text);
  const fence = "~".repeat(Math.max(3, ...Array.from(text.matchAll(/~+/gu), ([run]) => run.length + 1)));
  return `\n${fence}\n${text}\n${fence}`;
}

function safeEvidence(value: string | undefined, credentials: readonly string[], limit: number, feedback = "") {
  if (!value?.isWellFormed()) return;
  const raw = value.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)?/g, "]")
    .replace(/^[\t ]*\[[^\]\r\n]+\]:[^\r\n]*/gm, "").trim();
  const lines = (githubText(raw, Infinity) ?? "").split(/\r\n?|[\n\u0085\u2028\u2029]/u);
  const safe = lines.map((line) => line.replace(/<?\[链接已省略\]>?/gu, "").trimEnd())
    .filter((line) => !containsSensitiveText(line, credentials));
  const joined = safe.join("\n").trim();
  if (!/[\p{L}\p{N}]/u.test(joined) || credentials.some((credential) => normalizeSensitiveText(joined).includes(credential))) return;
  if (joined.length <= limit) return safe.length === lines.length ? joined : `${joined}\n（部分原文已省略）`;

  const terms = feedback.toLowerCase().match(/[a-z][\w-]{2,}|[\p{Script=Han}]{2,}/gu) ?? [];
  const prioritized = safe.map((line, index) => ({ line, index, score: terms.filter((term) => line.toLowerCase().includes(term)).length * 2 +
    Number(/\bbreaking(?: change)?\b|破坏性|不兼容|必须升级/iu.test(line)) }));
  const selected: typeof prioritized = [];
  let remaining = limit - 20;
  for (const item of prioritized.sort((a, b) => b.score - a.score)) {
    if (item.line.length > remaining && (selected.length || remaining < 80)) continue;
    const line = item.line.length <= remaining ? item.line : `${item.line.slice(0, remaining - 1).toWellFormed().replace(/\s+\S*$/u, "")}…`;
    selected.push({ ...item, line });
    remaining -= line.length + 1;
    if (remaining <= 0) break;
  }
  return `${selected.sort((a, b) => a.index - b.index).map(({ line }) => line).join("\n").trim()}\n（部分原文已省略）`;
}

function issueNumber(value: unknown) {
  if (value && typeof value === "object" && "number" in value && typeof value.number === "number" &&
    Number.isSafeInteger(value.number) && value.number > 0) return value.number;
}

function formatFeedbackSource(source: FeedbackSource | undefined, credentials: readonly string[]) {
  if (!source) return "频道：未公开\n用户：未公开";

  function safeName(value?: string | null) {
    if (!value?.isWellFormed()) return;
    const name = singleLine(value);
    if (!name || /\d{17,}/u.test(name.normalize("NFKC")) || containsSensitiveText(value, credentials) || containsSensitiveText(name, credentials)) return;
    return escapeIssueText(name);
  }

  const channelName = safeName(source.channelName);
  const channel = source.threadParentName === undefined
    ? channelName ?? "未知频道"
    : `${safeName(source.threadParentName) ?? "未知父频道"} / ${channelName ?? "未知线程"}`;
  const username = safeName(source.username) ?? "未知用户";
  return `频道：${channel}\n用户：${username}`;
}

function formatIssue(suggestion: string, source: string) {
  const heading = singleLine(suggestion);
  const available = titleLimit - titlePrefix.length;
  const summary = heading.length <= available
    ? heading
    : `${heading.slice(0, available - 1).replace(/[\uD800-\uDBFF]$/u, "").trimEnd()}…`;
  return { title: titlePrefix + summary, body: `内容：\n\n${source}\n反馈：${renderFeedbackText(suggestion)}` };
}

export function createFeedbackReporter(
  settings: NonNullable<ReturnType<typeof readFeedbackSettings>>,
  models: Models,
  modelRef: BotModelRefs["ask"],
  instructions: string,
  { fetcher = fetch, knownCredentials = [], releaseGitHub = {}, statePath = ":memory:" }: {
    fetcher?: typeof fetch;
    knownCredentials?: readonly (string | undefined)[];
    releaseGitHub?: GitHubRestOptions;
    statePath?: string;
  } = {},
) {
  const { repo, token } = settings;
  const credentials = [token, releaseGitHub.token, ...knownCredentials].map((value) => normalizeSensitiveText(value?.trim() ?? "")).filter(Boolean);
  const model = models.getModel(modelRef.provider, modelRef.modelId);
  if (!model) throw new Error("找不到反馈分类所用的问答模型");

  const db = new DatabaseSync(statePath, { timeout: 5_000 });
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS discord_feedback_requests (
        request_id TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        author_id TEXT NOT NULL,
        issue_number INTEGER,
        original_feedback TEXT,
        announcement_context TEXT,
        supplement TEXT,
        response TEXT,
        receipt_id TEXT UNIQUE
      );
    `);
  } catch (error) {
    db.close();
    throw error;
  }
  const reserve = db.prepare(`
    INSERT OR IGNORE INTO discord_feedback_requests
      (request_id, repo, channel_id, author_id, original_feedback, announcement_context)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const recordIssue = db.prepare("UPDATE discord_feedback_requests SET issue_number = ?, response = ? WHERE request_id = ?");
  const recordSupplement = db.prepare("UPDATE discord_feedback_requests SET supplement = ? WHERE request_id = ?");
  const recordAmendment = db.prepare("UPDATE discord_feedback_requests SET response = ? WHERE request_id = ?");
  const recordReceipt = db.prepare("UPDATE discord_feedback_requests SET receipt_id = ? WHERE request_id = ?");
  const request = db.prepare("SELECT * FROM discord_feedback_requests WHERE request_id = ?");
  const byReceipt = db.prepare("SELECT * FROM discord_feedback_requests WHERE receipt_id = ?");
  const amending = new Set<number>();

  const classify = async (excerpts: readonly string[], signal: AbortSignal, report?: FeedbackDiagnostic, context?: ClassifierContext) => {
    const started = performance.now();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(classificationTimeoutMs)]);
    const finish = (code: ClassificationCode) => { report?.(code, Math.round(performance.now() - started)); };
    let response;
    try {
      response = await untilAborted(deadline, () => models.completeSimple(model, {
        systemPrompt: instructions,
        messages: [{ role: "user", content: JSON.stringify({ excerpts, context }), timestamp: Date.now() }],
      }, { signal: deadline, maxTokens: 1024, reasoning: "minimal" }));
    } catch {
      // Providers can reject or return an error stop reason.
    }
    if (deadline.aborted) return finish(signal.aborted ? "classification_canceled" : "classification_timeout");
    if (response?.stopReason === "aborted") return finish("classification_canceled");
    if (!response || response.stopReason === "error") return finish("classification_provider_error");
    if (response.stopReason !== "stop" || response.content.some((part) => part.type === "toolCall")) return finish("classification_output_invalid");
    const output = response.content.filter((part) => part.type === "text").map((part) => part.text).join("");
    const suggestion = parseSuggestion(output);
    if (suggestion === null) return finish("classification_no_candidate");
    if (!suggestion) return finish("classification_output_invalid");
    if (containsSensitiveText(suggestion, credentials) || isAmbiguousFeedback(suggestion)) return finish("classification_candidate_rejected");
    if (!excerpts.some((excerpt) => isAuthoredFeedbackExcerpt(excerpt, suggestion))) return finish("classification_not_authored");
    finish("classification_accepted");
    return suggestion;
  };

  async function writeIssue(issue: { title?: string; body: string }, signal: AbortSignal, report?: FeedbackDiagnostic, number?: number) {
    const started = performance.now();
    const writeSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    report?.("write_started");
    let outcome;
    try {
      outcome = await untilAborted(writeSignal, async () => {
        const response = await fetcher(`https://api.github.com/repos/${repo}/issues${number === undefined ? "" : `/${number}`}`, {
          method: number === undefined ? "POST" : "PATCH", redirect: "error", signal: writeSignal,
          headers: { ...githubHeaders(token), "Content-Type": "application/json" },
          body: JSON.stringify(issue),
        });
        if (response.status !== (number === undefined ? 201 : 200) || response.redirected || !response.body || writeSignal.aborted) {
          cancelGitHubBody(response);
          if (response.status >= 400 && response.status < 500 && response.status !== 408) return "rejected" as const;
          return;
        }
        const result = await readGitHubJson(response.body, withAbortSignal(writeSignal, BACKGROUND_CONTEXT));
        const written = issueNumber(result);
        if (number === undefined || (written === number && (result as { body?: unknown }).body === issue.body)) return written;
      });
    } catch {
      // The request may have reached GitHub even when its result is unavailable.
    }
    const elapsed = Math.round(performance.now() - started);
    report?.(outcome === "rejected" ? "write_rejected" : outcome === undefined ? "write_unconfirmed"
      : number === undefined ? "write_created" : "write_updated", elapsed);
    return outcome;
  }

  function releasesFor(discord: FeedbackDiscord, target = discord.target) {
    if (!target || !isBotReplyTarget(target, discord.botId)) return [];
    return announcementReleases(target, discord.announcementRepos)
      .filter(({ repo, tag }) => !containsSensitiveText(`${repo} ${tag ?? ""}`, credentials));
  }

  async function releaseContext(discord: FeedbackDiscord, target: ReplyMessage, release: AnnouncementRelease, feedback: string, signal: AbortSignal) {
    const lookup = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const publicRelease = await readFeedbackRelease(release, lookup, { fetcher: releaseGitHub.fetcher });
    const verified = publicRelease ?? (releaseGitHub.token ? await readFeedbackRelease(release, lookup, releaseGitHub) : undefined);
    const notes = safeEvidence(verified?.notes, credentials, 1_550, feedback);
    const notesText = notes ? renderFeedbackText(notes) : verified ? "没有可安全引用的发布说明。" : "未能核实该版本的发布说明。";
    const missingLink = release.sourceLinks.length ? "" : "原播报没有提供 Release 链接。";
    const announcement = safeEvidence(target.content, credentials, 1_450, feedback);
    const sourceLink = discordMessageLink(discord.guildId, target);
    const header = "## 版本播报上下文\n\n";
    const sourceNotice = "原 Discord 播报：当前无法确认消息可公开，正文及链接未附入 Issue。";
    let issue: { title: string; body: string; originalFeedback: string; context: string } | undefined;
    if (publicRelease && release.tag) {
      // Only the public Release can supply Issue material. Use the Discord texts to select corroborated terms.
      const terms = [...new Set(Array.from((notes ?? "").matchAll(/`([a-z][\w-]{1,47})`/gi), ([, term]) => term))];
      const announcementTerms = new Set(target.content.split(/[^\w-]+/u));
      const feedbackTerms = new Set(feedback.split(/[^\w-]+/u));
      const formatTerms = (found: string[]) => found.slice(0, 8).map((term) => `\`${term}\``).join("、");
      const mentioned = formatTerms(terms.filter((term) => announcementTerms.has(term)));
      const omitted = formatTerms(terms.filter((term) => feedbackTerms.has(term)));
      const context = `${header}仓库与版本：${escapeIssueText(release.repo)} ${escapeIssueText(release.tag)}\n\n` +
        `${mentioned ? `原播报提到的公开发布说明条目涉及 ${mentioned}。` : "原播报中可公开核实的细节未取得。"}\n\n${sourceNotice}\n\n` +
        `期望：在该版本的播报中补充反馈所指出的遗漏，并写明已核实的影响。\n\n` +
        `发布说明：${notesText}\n\nRelease：${release.url}${missingLink ? `（${missingLink}链接由 GitHub 核实）` : ""}`;
      const originalFeedback = `用户指出版本播报缺少变更内容或影响说明。${omitted ? `相关公开条目涉及 ${omitted}。` : ""}`;
      const title = `${titlePrefix}版本播报遗漏｜${release.repo} ${release.tag}`;
      issue = { title: title.length <= titleLimit ? title : `${title.slice(0, titleLimit - 1)}…`, body: `反馈：${originalFeedback}\n\n${context}`,
        originalFeedback, context };
    }
    return {
      issue,
      reply: `${release.repo}${release.tag ? ` ${release.tag}` : ""} 的播报补充\n\n${missingLink ? `${missingLink}\n\n` : ""}` +
        `${notes ? `发布说明记载：${notesText}` : notesText}${!notes && announcement ? `\n\n原播报：${renderFeedbackText(announcement)}` : ""}` +
        `${sourceLink ? `\n\n原播报 <${sourceLink}>` : ""}${verified && release.url ? `\n\nRelease <${release.url}>` : ""}`,
    };
  }

  function responseNonce(id: string) {
    return createHash("sha256").update(`discord-feedback:${id}`).digest("hex").slice(0, 20);
  }

  function deliverSuccess(message: ReplyMessage, content: string) {
    return { content, nonce: responseNonce(message.id), saveReceipt: (receiptId: string) => { recordReceipt.run(receiptId, message.id); } };
  }

  async function amend(discord: FeedbackDiscord, suggestion: string, signal: AbortSignal, report?: FeedbackDiagnostic) {
    const { message, target, botId, fetchMessage } = discord;
    const receipt = target && feedbackReceipt(target.content);
    const unavailable = "无法核实这条回执对应的原反馈，未更新 GitHub Issue。";
    if (!target || !receipt || receipt.repo !== repo || !isBotReplyTarget(target, botId)) return unavailable;
    const number = receipt.number;
    const url = `https://github.com/${repo}/issues/${number}`;
    const originalId = replyTargetId(target);
    const stored = (byReceipt.get(target.id) ?? (originalId ? request.get(originalId) : undefined)) as FeedbackRow | undefined;
    if (stored && (stored.repo !== repo || stored.channel_id !== message.channelId || stored.author_id !== message.author.id ||
      stored.issue_number !== number || (originalId && originalId !== stored.request_id) || (stored.receipt_id && stored.receipt_id !== target.id))) return unavailable;
    const followUp = `补充请求：${stored?.announcement_context ? "用户要求补充该 Issue 的版本播报背景或来源。" : renderFeedbackText(suggestion)}`;
    const heading = "## Discord 反馈补充";
    if (!stored) {
      if (!receipt.legacy) return unavailable;
      const lookup = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
      const visited = new Set([message.id, target.id]);
      const original = await fetchReply(target, fetchMessage, lookup, visited);
      if (!original || original.system || original.webhookId || original.author.bot || original.author.id !== message.author.id) return unavailable;
      visited.add(original.id);
      const announcement = await fetchReply(original, fetchMessage, lookup, visited);
      const releases = releasesFor(discord, announcement);
      const extracted = feedbackMessage(original.content, botId, Boolean(releases.length));
      if (typeof extracted === "string" || containsSensitiveText(extracted.original, credentials) || isAmbiguousFeedback(extracted.original)) return unavailable;
      const authored = extracted.excerpts.join("\n\n");
      const release = selectAnnouncementRelease(releases, authored);
      const context = announcement && release ? await releaseContext(discord, announcement, release, authored, signal) : undefined;
      const draft = context?.issue?.body ?? (replyTargetId(original)
        ? "原反馈回复了一条 Discord 消息。当前无法核实可公开的播报来源，请确认可见范围后再补充。"
        : `原反馈：${renderFeedbackText(authored)}`);
      return `无法从现有记录核实旧回执与 Issue 的关联。以下内容可手动粘贴到 Issue 正文。\n\n${heading}\n\n` +
        `${draft}\n\n${context ? "补充请求：用户要求补充该 Issue 的版本播报背景或来源。" : followUp}`;
    }
    if (!stored.original_feedback || signal.aborted) return unavailable;
    if (amending.has(number)) return "这张 GitHub Issue 正在更新，请稍后再试。";
    amending.add(number);
    try {
      const announcement = stored.announcement_context;
      const originalSection = `原反馈：${stored.original_feedback}`;
      const parts = [originalSection, announcement, followUp].filter((part): part is string => Boolean(part));
      const draft = (reason: string) => `${reason}。以下内容可手动粘贴到 Issue 正文。\n\n${heading}\n\n${parts.join("\n\n")}`;
      const readBody = async () => {
        const issue = await readFeedbackGitHub(`${repo}/issues/${number}`, signal, { token, fetcher });
        if (issue?.number === number && !issue.pull_request && typeof issue.html_url === "string" && issue.html_url.toLowerCase() === url &&
          (issue.body === null || typeof issue.body === "string")) return issue.body ?? "";
      };
      const body = await readBody();
      if (body === undefined) return draft("无法核实 GitHub Issue 当前正文");
      const marker = `discord-feedback:${responseNonce(stored.request_id)}`;
      const start = `<!-- ${marker} -->`;
      const end = `<!-- /${marker} -->`;
      const previous = stored.supplement;
      if (previous ? !body.includes(previous) || body.split(marker).length !== 3 : body.includes(marker)) {
        return draft("Issue 的反馈补充区块与保存的版本不同");
      }
      const added = parts.filter((part) => !body.includes(part));
      if (!added.length) return `GitHub Issue 已包含这条反馈补充：${url}`;
      const supplement = previous ? `${previous.slice(0, -end.length).trimEnd()}\n\n${added.join("\n\n")}\n${end}`
        : `${start}\n${heading}\n\n${added.join("\n\n")}\n${end}`;
      const updated = previous ? body.replace(previous, () => supplement) : `${body}${body ? "\n\n" : ""}${supplement}`;
      if (updated.length > 65_536) return draft("GitHub Issue 正文没有足够空间添加反馈补充");
      if (await readBody() !== body) return draft("复核时发现 GitHub Issue 正文有变化或无法读取");
      if (signal.aborted) return;
      if (!reserve.run(message.id, repo, message.channelId, message.author.id, null, null).changes) return false;
      const outcome = await writeIssue({ body: updated }, signal, report, number);
      if (outcome === "rejected") return draft("暂时无法更新 GitHub Issue");
      if (outcome === undefined) return `暂时无法确认 GitHub Issue 是否已更新。请先查看：${url}`;
      const summary = [added.includes(originalSection) && "原反馈",
        added.includes(announcement ?? "") && "原播报和 Release 核验情况", added.includes(followUp) && "你的补充请求"].filter(Boolean).join("、");
      const response = `已更新 GitHub Issue，补充了${summary}：${url}`;
      db.exec("BEGIN IMMEDIATE");
      try {
        recordSupplement.run(supplement, stored.request_id);
        recordAmendment.run(response, message.id);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      return deliverSuccess(message, response);
    } finally {
      amending.delete(number);
    }
  }

  function replay(message: ReplyMessage) {
    const stored = request.get(message.id) as FeedbackRow | undefined;
    if (!stored) return;
    if (stored.repo === repo && stored.channel_id === message.channelId && stored.author_id === message.author.id && stored.response && !stored.receipt_id) {
      return deliverSuccess(message, stored.response);
    }
    return false;
  }

  async function submit({ discord, context, newIssue, original, excerpts, ...source }: FeedbackMessage & FeedbackSource & {
    discord?: FeedbackDiscord;
    context?: Exclude<ClassifierContext, "new_issue">;
    newIssue?: boolean;
  }, signal: AbortSignal, report?: FeedbackDiagnostic) {
    if (signal.aborted) {
      report?.("preflight_canceled");
      return;
    }
    const message = discord?.message;
    const saved = message && replay(message);
    if (saved !== undefined) return saved;
    function preflight(text: string) {
      if (containsSensitiveText(text, credentials) || (newIssue && isPrivateFeedback(text, source))) {
        report?.("preflight_sensitive");
        return false;
      }
      if (isAmbiguousFeedback(text)) {
        report?.("preflight_ambiguous");
        return false;
      }
      return true;
    }
    if (!preflight(original)) return newIssue ? clarifyNewIssue : undefined;

    if (newIssue && !hasIssueTopic({ original, excerpts })) {
      if (!discord?.target || discord.privateSource || context === "release_announcement") return clarifyNewIssue;
      const lookup = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
      const previous = await readFeedbackReply(discord.message, discord.botId, discord.target, discord.fetchMessage, lookup, feedbackReceipt);
      if (!previous) return clarifyNewIssue;
      const input = feedbackMessage(previous.content, discord.botId, true);
      if (typeof input === "string" || !preflight(input.original) || !hasIssueTopic(input) || feedbackNewIssueIntent(input) === "question") return clarifyNewIssue;
      excerpts = input.excerpts;
    }
    const suggestion = await classify(excerpts, signal, report, context ?? (newIssue ? "new_issue" : undefined));
    if (signal.aborted) return;
    if (!suggestion) return newIssue ? clarifyNewIssue : undefined;
    const selected = { original: suggestion, excerpts: [suggestion] };
    if (newIssue && (!hasIssueTopic(selected) || feedbackNewIssueIntent(selected))) return clarifyNewIssue;
    if (context === "issue_context" && discord) return amend(discord, suggestion, signal, report);

    const authored = excerpts.join("\n");
    const releases = discord && context === "release_announcement" ? releasesFor(discord) : [];
    const release = selectAnnouncementRelease(releases, authored);
    if (!release && releases.length > 1) return "这条播报包含多个 Release。请直接回复原播报并指出反馈对应的仓库或版本。";
    const announcement = release && discord?.target ? await releaseContext(discord, discord.target, release, authored, signal) : undefined;
    if (signal.aborted) return;
    if (context === "release_announcement" && !announcement) {
      return "已找到原播报，但未能核实对应的 Release。请直接回复原播报并注明版本，GitHub 未建单。";
    }
    if (announcement && !announcement.issue) {
      return `${announcement.reply}\n\n未能核实该 Release 的公开范围。可在当前频道补充播报，GitHub 未建单。`;
    }
    const proposal = announcement?.issue;
    // Discord history and Release replies lack a public-source check for their metadata.
    const origin = formatFeedbackSource(proposal || newIssue || discord?.privateSource ? undefined : source, credentials);
    const issue = proposal ? { title: proposal.title, body: `${origin}\n\n${proposal.body}` } : formatIssue(suggestion, origin);
    if (message && !reserve.run(message.id, repo, message.channelId, message.author.id,
      proposal?.originalFeedback ?? renderFeedbackText(suggestion), proposal?.context ?? null).changes) return false;
    const outcome = await writeIssue(issue, signal, report);
    if (outcome === "rejected") return announcement ? `${rejectedSubmission}\n\n${announcement.reply}` : rejectedSubmission;
    if (outcome === undefined) return announcement ? `${unknownSubmission}\n\n${announcement.reply}` : unknownSubmission;
    const receipt = `已提交 GitHub Issue：https://github.com/${repo}/issues/${outcome}`;
    if (message) {
      const response = announcement ? `${receipt}\n\n${announcement.reply}` : receipt;
      recordIssue.run(outcome, response, message.id);
      return deliverSuccess(message, response);
    }
    return receipt;
  }
  return Object.assign(submit, { replay, close: () => db.close() });
}
