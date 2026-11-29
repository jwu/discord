import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai/models";
import type { BotModelRefs } from "./bot_models.ts";
import type { readFeedbackSettings } from "./bot_settings.ts";
import { isAuthoredFeedbackExcerpt, untilAborted, type FeedbackMessage } from "./discord_reply.ts";
import { cancelGitHubBody, githubHeaders, readGitHubJson } from "./github_rest.ts";

const suggestionLimit = 600;
const titlePrefix = "[用户反馈] ";
const titleLimit = 100;
const classificationTimeoutMs = 15_000;
const unknownSubmission = "暂时无法确认 GitHub Issue 是否已创建。请先查看反馈仓库。";
const rejectedSubmission = "暂时无法创建 GitHub Issue。";

type FeedbackSource = { channelName?: string; threadParentName?: string | null; username?: string };

type ClassificationCode = "classification_timeout" | "classification_canceled" | "classification_provider_error"
  | "classification_output_invalid" | "classification_no_candidate" | "classification_candidate_rejected"
  | "classification_not_authored" | "classification_accepted";
export type FeedbackDiagnostic = (code: ClassificationCode
  | "disabled" | "gateway_mention_missing" | "forwarded" | "no_authored_mention" | "no_authored_excerpt"
  | "preflight_canceled" | "preflight_sensitive" | "preflight_ambiguous"
  | "write_started" | "write_created" | "write_rejected" | "write_unconfirmed", elapsedMs?: number) => void;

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

function formatIssue(suggestion: string, source: FeedbackSource, credentials: readonly string[]) {
  function safeName(value?: string | null) {
    if (!value?.isWellFormed()) return;
    const name = singleLine(value);
    if (!name || /\d{17,}/u.test(name.normalize("NFKC")) || containsSensitiveText(value, credentials) || containsSensitiveText(name, credentials)) return;
    return escapeIssueText(name);
  }

  const heading = singleLine(suggestion);
  const available = titleLimit - titlePrefix.length;
  const summary = heading.length <= available
    ? heading
    : `${heading.slice(0, available - 1).replace(/[\uD800-\uDBFF]$/u, "").trimEnd()}…`;
  const channelName = safeName(source.channelName);
  const channel = source.threadParentName === undefined
    ? channelName ?? "未知频道"
    : `${safeName(source.threadParentName) ?? "未知父频道"} / ${channelName ?? "未知线程"}`;
  const username = safeName(source.username) ?? "未知用户";
  const text = suggestion.replace(/\r\n?|[\u0085\u2028\u2029]/gu, "\n").replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, " ");
  let feedback = escapeIssueText(text);
  if (text.includes("\n")) {
    const fence = "~".repeat(Math.max(3, ...Array.from(text.matchAll(/~+/gu), ([run]) => run.length + 1)));
    feedback = `\n${fence}\n${text}\n${fence}`;
  }
  return {
    title: titlePrefix + summary,
    body: `内容：\n\n频道：${channel}\n用户：${username}\n反馈：${feedback}`,
  };
}

export function createFeedbackReporter(
  settings: NonNullable<ReturnType<typeof readFeedbackSettings>>,
  models: Models,
  modelRef: BotModelRefs["ask"],
  instructions: string,
  { fetcher = fetch, knownCredentials = [] }: { fetcher?: typeof fetch; knownCredentials?: readonly (string | undefined)[] } = {},
) {
  const { repo, token } = settings;
  const credentials = [token, ...knownCredentials].map((value) => normalizeSensitiveText(value?.trim() ?? "")).filter(Boolean);
  const model = models.getModel(modelRef.provider, modelRef.modelId);
  if (!model) throw new Error("找不到反馈分类所用的问答模型");

  const classify = async (excerpts: readonly string[], signal: AbortSignal, report?: FeedbackDiagnostic) => {
    const started = performance.now();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(classificationTimeoutMs)]);
    const finish = (code: ClassificationCode) => { report?.(code, Math.round(performance.now() - started)); };
    let response;
    try {
      response = await untilAborted(deadline, () => models.completeSimple(model, {
        systemPrompt: instructions,
        messages: [{ role: "user", content: JSON.stringify({ excerpts }), timestamp: Date.now() }],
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

  return async ({ original, excerpts, ...source }: FeedbackMessage & FeedbackSource, signal: AbortSignal, report?: FeedbackDiagnostic) => {
    if (signal.aborted) {
      report?.("preflight_canceled");
      return;
    }
    if (containsSensitiveText(original, credentials)) {
      report?.("preflight_sensitive");
      return;
    }
    if (isAmbiguousFeedback(original)) {
      report?.("preflight_ambiguous");
      return;
    }
    const suggestion = await classify(excerpts, signal, report);
    if (!suggestion || signal.aborted) return;

    const issue = formatIssue(suggestion, source, credentials);
    const started = performance.now();
    const writeSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    report?.("write_started");
    let outcome;
    try {
      outcome = await untilAborted(writeSignal, async () => {
        const response = await fetcher(`https://api.github.com/repos/${repo}/issues`, {
          method: "POST", redirect: "error", signal: writeSignal,
          headers: { ...githubHeaders(token), "Content-Type": "application/json" },
          body: JSON.stringify(issue),
        });
        if (response.status !== 201 || !response.body || writeSignal.aborted) {
          cancelGitHubBody(response);
          if (response.status >= 400 && response.status < 500 && response.status !== 408) return "rejected" as const;
          return;
        }
        const result = await readGitHubJson(response.body, withAbortSignal(writeSignal, BACKGROUND_CONTEXT));
        if (result && typeof result === "object" && "number" in result && typeof result.number === "number" &&
          Number.isSafeInteger(result.number) && result.number > 0) return result.number;
      });
    } catch {
      // A failed request or an unreadable response can leave the outcome unknown.
    }
    const elapsed = Math.round(performance.now() - started);
    if (outcome === "rejected") {
      report?.("write_rejected", elapsed);
      return rejectedSubmission;
    }
    if (outcome === undefined) {
      report?.("write_unconfirmed", elapsed);
      return unknownSubmission;
    }
    report?.("write_created", elapsed);
    return `已提交 GitHub Issue：https://github.com/${repo}/issues/${outcome}`;
  };
}
