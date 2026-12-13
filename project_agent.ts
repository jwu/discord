import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { AssistantEntry, configure, createRegistry, defineDoc, defineDocFamily, defineEntry, Harness, LiveDoc, type ConversationId, type SubmissionDraft, type SubmissionId, type SubmissionRecord, type Tx, UserEntry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Models } from "@earendil-works/pi-ai/models";
import type { BotModelRefs } from "./bot_models.ts";
import { githubAskTools, type GitHubAskScope } from "./github_ask_tools.ts";
import { cancelGitHubBody, fetchGitHubResponse, githubHeaders, githubText, readGitHubJson, type GitHubRestOptions } from "./github_rest.ts";
import { projectInstructions, type ProjectPrompts, type ProjectPurpose } from "./project_prompts.ts";

export type ProjectEvent = {
  id: string;
  type: "PushEvent" | "PullRequestEvent" | "IssuesEvent" | "ReleaseEvent"
    | "IssueCommentEvent" | "PullRequestReviewCommentEvent" | "CommitCommentEvent";
  url: string;
  at?: string;
  actor?: string;
  action?: string;
  ref?: string;
  number?: number;
  title?: string;
  pullRequestBody?: string;
  relatedIssueNumbers?: number[];
  merged?: boolean;
  tag?: string;
  releaseBody?: string;
  releaseId?: number;
  releasePrerelease?: boolean;
  commentBody?: string;
  commentTarget?: "issue" | "pull_request" | "commit";
  filePath?: string;
};

type RepositoryActivity = { repo: string; events: ProjectEvent[] } | { repo: string; unavailable: string };

export type ProjectSnapshot = {
  fetchedAt: string;
  repositories: RepositoryActivity[];
};

type AgentOptions = {
  statePath: string; models: Models; modelRefs: BotModelRefs; prompts: ProjectPrompts;
  github?: GitHubRestOptions & { detailLookup?: DetailLookupOptions };
};
type AgentRequest = { requestId: string; signal: AbortSignal };
type BatchAttempt = { batchId: string; attempt: number };
type BatchRequest = AgentRequest & BatchAttempt & { lookupDetails?: boolean };
type AnnouncementGeneration = BatchAttempt & { kind: "announce" };
type DigestGeneration = BatchAttempt & { kind: "digest"; channelId: string };
export type SummaryGeneration = AnnouncementGeneration | DigestGeneration;
export type SummaryInspection = { status: "missing" | "running" } | { status: "settled"; content: string | null };

export function summaryRequestId(batchId: string, attempt: number) {
  return `announcement:${batchId}:${attempt}`;
}

function generationSessionKey(generation: SummaryGeneration) {
  const { batchId, attempt } = generation;
  return generation.kind === "announce" ? `announce:batch:${batchId}:${attempt}` : `digest:${generation.channelId}:${batchId}:${attempt}`;
}
export type ReplyHistoryEntry = { authorType: "user" | "bot"; authorId: string; messageId: string; content: string };
type AskInput = { question: string; replyHistory: ReplyHistoryEntry[]; githubSnapshot?: ProjectSnapshot };
type AnnouncementInput = { repository: string; newEvents: ProjectEvent[] };
type DigestInput = {
  eventType: ProjectEvent["type"];
  newEvents: DigestEvent[];
  omitted?: { total: number; byRepository: { repo: string; count: number; url: string }[] };
};
type AskRequest = AgentRequest & {
  sessionKey: string;
  question: string;
  replyHistory: ReplyHistoryEntry[];
  // Lets the caller report the deadline before the conversation confirms it is idle.
  onCancellation?(stop: () => Promise<void>): void;
} & ({ mode: "repository"; snapshot: ProjectSnapshot; repos: readonly string[] } | { mode: "general" });
export type SummarizeRequest = BatchRequest & {
  repo: string;
  events: ProjectEvent[];
};

export type DigestEvent = { repo: string; event: ProjectEvent };
export type SummarizeDigestRequest = BatchRequest & {
  channelId: string;
  eventType: ProjectEvent["type"];
  events: DigestEvent[];
};

export type SummaryInput = AnnouncementGeneration | (DigestGeneration & Pick<SummarizeDigestRequest, "eventType" | "events">);

type FetchOptions = {
  signal?: AbortSignal;
  token?: string;
  limit?: number;
  includeAnnouncementDetails?: boolean;
  fetcher?: typeof fetch;
};

// Event payloads omit PR titles and bodies, so every opened PR usually needs one GET.
const defaultDetailLookup = { limit: 20, concurrency: 4, ms: 5_000 };
type DetailLookupOptions = Partial<typeof defaultDetailLookup>;
const discordMessageLimit = 1900;
const digestDetailLimit = 50;
const digestFooterRepoLimit = 10;
const digestFooterLimit = 1000;

type PullRequestDetails = Pick<ProjectEvent, "title" | "pullRequestBody" | "relatedIssueNumbers">;
type PullRequestLookup = PullRequestDetails & { kind: "pull"; repository: string; number: number };
type ReleaseLookup = { kind: "release"; repository: string; id?: number; targets: { event: ProjectEvent; prerelease?: boolean }[] };

type ReleaseBlock = { label: string; url: string; attribution: string; notes: string };
const ReleaseSummaryEntry = defineEntry<ReleaseBlock[]>("discord.release-summary");
type GroupedRelease = ReleaseBlock & { tag?: string; at?: string };
type ReleaseGroup = { repo: string; releases: GroupedRelease[] };
const ReleaseGroupsEntry = defineEntry<{ groups: ReleaseGroup[]; hasOtherEvents: boolean }>("discord.release-groups");
const releaseSections = [["features", "新功能"], ["changes", "改动"], ["fixes", "Bug 修复"]] as const;

function detailPrefix(value: string, limit: number) {
  const input = value.slice(0, limit);
  if (value.length <= limit) return input;
  // Keep complete words or sentences before redacting credentials and URLs.
  const boundary = input.search(/(?:\s|(?<=[。！？]))[^\s。！？]*$/);
  return input.slice(0, Math.max(0, boundary));
}

function pullRequestText(value: unknown, field: "title" | "body", token?: string) {
  if (typeof value !== "string") return;
  const limit = field === "title" ? 240 : 1_000;
  let input = detailPrefix(value, limit * 2);
  if (field === "body") input = input.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
  const text = githubText(input.trim(), limit, token);
  if (text?.replace(/\[(?:链接已省略|已隐藏)\]/g, "").trim()) return text;
}

function relatedIssueNumbers(repo: string, value: unknown) {
  if (typeof value !== "string") return;
  const repository = githubRepository(repo);
  if (!repository) return;
  const numbers = new Set<number>();
  const body = value.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t\r]*$|(?![\s\S]))/gm, "")
    .replace(/`[^`\n]*`/g, "")
    .replace(/\[[^\]\n]*\]\(<?([^)>\s]+)>?(?:[ \t]+"[^"\n]*")?\)/g, "$1");
  const reference = /https?:\/\/[^\s<>,;，；]+|(?<![\w/.-])(?:\/?[\w.-]+\/[\w.-]+\/|\/)?issues\/\d+\b|[\w.-]+\/[\w.-]+#\d+|(?<![\w/#-])#\d+/gi;
  for (const line of body.split(/\r?\n/)) {
    const related = line.match(/^\s*(?:[-*]\s+)?\**(?:关联(?:\s*(?:Issue|工单))?|Related\s+Issues?)\**\s*[:：]\s*\**(.*)/i)?.[1];
    const closing = line.match(/^\s*(?:[-*]\s+)?\**(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+(.*)/i)?.[1];
    const references = (related ?? closing ?? "").matchAll(reference);
    for (const match of references) {
      if (related === undefined && match.index !== 0) break;
      const [target] = match;
      const issue = target.match(/^(?:(?:(?:https:\/\/github\.com\/|\/)?([\w.-]+\/[\w.-]+)\/|\/)?issues\/|(?:([\w.-]+\/[\w.-]+))?#)(\d+)(?:\/?[).。!！?？]*|#issuecomment-\d+)$/i);
      if (!issue || (issue[1] ?? issue[2] ?? repository).toLowerCase() !== repository) continue;
      const number = positiveNumber(Number(issue[3]));
      if (number !== undefined) numbers.add(number);
    }
  }
  if (numbers.size) return [...numbers];
}

const releasePlaceholder = /^(?:tbd|todo|n\/?a|none|no changes|no release notes(?: provided)?|无(?:说明|更新|变更)?|暂无(?:发布说明|说明|更新|变更)?|待(?:补充|填写))$/i;
const releaseHeading = /^(?:release notes|what['’]s (?:changed|new)|(?:breaking |other )?changes|improvements|(?:new )?features|(?:bug )?fixes|enhancements|highlights|known issues|更新说明|发布说明|新增(?:功能)?|修复|其他改动)$/i;
const releaseChangelog = /^\[?(?:full changelog|changelog|完整(?:更新|变更)(?:日志|记录))\]?(?:\s*[:：]\s*(?:\[?(?:[^\s\[\]]+\.{2,3}[^\s\[\]]+|view changelog|查看(?:详情|完整日志|更新日志))\]?)?)?$/i;

function releaseNoteKind(line: string) {
  const plain = line.replace(/\[(?:链接已省略|已隐藏)\]/g, "").replace(/[*_`]/g, "")
    .replace(/^[\s#>+\-\p{Extended_Pictographic}\uFE0F]*(?:\d+[.)]\s*)?(?:\[[ x]\]\s*)?/iu, "")
    .replace(/[\s#!。.…\p{Extended_Pictographic}\uFE0F]+$/gu, "");
  const label = plain.replace(/^[\s[(]+|[\s\]):：]+$/g, "");
  if (!/[\p{L}\p{N}]/u.test(label) || releasePlaceholder.test(label) || releaseChangelog.test(plain)) return;
  return releaseHeading.test(label) ? "heading" : "detail";
}

function releaseTextPrefix(value: string, limit: number) {
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

function releaseText(value: unknown, field: "title" | "body", token?: string) {
  if (typeof value !== "string") return;
  const limit = field === "title" ? 240 : 1_000;
  const inputLimit = limit * 2;
  let input = releaseTextPrefix(value, inputLimit);
  if (value.length > inputLimit) {
    // Do not keep a partly captured credential or URL from the raw input.
    const boundary = input.search(/(?:\s|(?<=[。！？；，、：]))[^\s。！？；，、：]*$/u);
    if (boundary !== -1) input = input.slice(0, boundary);
    else if (!/^\p{Script=Han}+$/u.test(input)) return;
  }
  // Redact the configured credential before removing markup that could contain part of it.
  if (token) input = input.replaceAll(token, "[已隐藏]");
  input = input.replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/\]\((?:[^()\r\n]|\([^()\r\n]*\))*\)?/g, "]")
    .replace(/^[\t ]*\[[^\]\r\n]+\]:[^\r\n]*/gm, "");
  // Allow redaction markers to expand the bounded input before truncating the cleaned output.
  const redacted = githubText(input, limit * 2 * "[链接已省略]".length);
  if (!redacted) return;
  let cleaned = redacted
    .replace(/\b(?:gh[pousr]_[a-z\d]+|github_pat_[a-z\d_]+)\b/gi, "[已隐藏]")
    .replace(/\b(?:https?|ftp):[^\s<>"'`]+/gi, "[链接已省略]")
    .trim();
  if (field === "body") cleaned = cleaned.split(/\r?\n/).filter(releaseNoteKind).join("\n").trim();
  let output = releaseTextPrefix(cleaned, limit);
  if (cleaned.length > limit) {
    const boundary = output.search(/(?:\s|(?<=[。！？；，、：]))[^\s。！？；，、：]*$/u);
    // An early separator should not discard most of an otherwise readable prefix.
    if (boundary >= limit / 2) output = output.slice(0, boundary);
  }
  const text = output.trim().toWellFormed();
  if (field === "title") return text.replace(/\[(?:链接已省略|已隐藏)\]/g, "").trim() ? text : undefined;
  if (text.split(/\r?\n/).some((line) => releaseNoteKind(line) === "detail")) return text;
}

function githubRepository(value: unknown) {
  const repo = readString(value);
  if (repo && repo === repo.trim() && /^[a-z\d-]+\/[a-z\d_.-]+$/i.test(repo) && !/\/\.{1,2}$/.test(repo)) return repo.toLowerCase();
}

export function isReleaseAnnouncement(action?: string) {
  return action === "published" || action === "released" || action === "prereleased";
}

function validReleaseTag(tag?: string) {
  return tag && tag.isWellFormed() && !/[\s\p{Cc}]|^\.{1,2}$/u.test(tag);
}

function matchesPublishedRelease(item: Record<string, unknown>, lookup: ReleaseLookup) {
  const id = positiveNumber(item.id);
  const prefix = "https://api.github.com/repos/";
  const suffix = `/releases/${id}`;
  const url = readString(item.url);
  const publishedAt = readString(item.published_at);
  return id !== undefined && (lookup.id === undefined || id === lookup.id) && item.draft === false && typeof item.prerelease === "boolean"
    && publishedAt && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(publishedAt)
    && Number.isFinite(Date.parse(publishedAt)) && new Date(publishedAt).toISOString().slice(0, 19) === publishedAt.slice(0, 19)
    && url?.startsWith(prefix) && url.endsWith(suffix) && githubRepository(url.slice(prefix.length, -suffix.length)) === lookup.repository;
}

async function prepareSummaryDetails(events: DigestEvent[], signal: AbortSignal, lookup: boolean,
  { token, fetcher = fetch, detailLookup }: GitHubRestOptions & { detailLookup?: DetailLookupOptions } = {}) {
  const { limit: detailLookupLimit, concurrency: detailLookupConcurrency, ms: detailLookupMs } = { ...defaultDetailLookup, ...detailLookup };
  signal.throwIfAborted();
  const lookups = new Map<string, PullRequestLookup | ReleaseLookup>();
  const issues = new Map<string, Set<number>>();
  for (const { repo, event } of events) {
    if (event.type !== "IssuesEvent" && event.commentTarget !== "issue") continue;
    const number = positiveNumber(event.number);
    const repository = githubRepository(repo);
    if (repository && number !== undefined) {
      const numbers = issues.get(repository) ?? new Set<number>();
      numbers.add(number);
      issues.set(repository, numbers);
    }
  }
  const projected = events.map(({ repo, event }) => {
    if (event.type === "ReleaseEvent") {
      const { releaseId, releasePrerelease, releaseBody, ...original } = event;
      if (!isReleaseAnnouncement(event.action)) return { repo, event: original };
      const release = { ...original, releasePrerelease, title: releaseText(original.title, "title", token), releaseBody: releaseText(releaseBody, "body", token) };
      const repository = githubRepository(repo);
      const id = positiveNumber(releaseId);
      const tag = event.tag;
      if (lookup && !release.releaseBody && repository && tag && validReleaseTag(tag) && (id !== undefined || releaseId === undefined)) {
        const path = `${repository}/releases/${id ?? `tags/${encodeURIComponent(tag)}`}`;
        let details = lookups.get(path);
        if (details?.kind !== "release") {
          details = { kind: "release", repository, id, targets: [] };
          lookups.set(path, details);
        }
        details.targets.push({ event: release, prerelease: releasePrerelease });
      }
      return { repo, event: release };
    }
    if (event.type !== "PullRequestEvent") return { repo, event };
    const title = pullRequestText(event.title, "title", token);
    const body = pullRequestText(event.pullRequestBody, "body", token);
    const repository = githubRepository(repo);
    const number = positiveNumber(event.number);
    let details: PullRequestLookup | undefined;
    if (repository && number !== undefined) {
      const path = `${repository}/pulls/${number}`;
      let pull = lookups.get(path);
      if (pull?.kind !== "pull") {
        pull = { kind: "pull", repository, number };
        lookups.set(path, pull);
      }
      pull.title ??= title;
      pull.pullRequestBody ??= body;
      if (event.relatedIssueNumbers?.length) {
        pull.relatedIssueNumbers = [...new Set([...pull.relatedIssueNumbers ?? [], ...event.relatedIssueNumbers])];
      }
      details = pull;
    }
    return { repo, event: { ...event, title, pullRequestBody: body }, details };
  });

  const missing = lookup ? [...lookups].filter(([, details]) =>
    details.kind === "release" || !details.title || !details.pullRequestBody) : [];
  if (missing.length) {
    // Fill the shared budget with missing release notes first, preserving order within each kind.
    missing.sort(([, a], [, b]) => Number(b.kind === "release") - Number(a.kind === "release"));
    const deadline = performance.now() + detailLookupMs;
    const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(detailLookupMs)]);
    const context = withAbortSignal(lookupSignal, BACKGROUND_CONTEXT);
    const headers = githubHeaders(token);
    const queue = missing.slice(0, detailLookupLimit);
    let next = 0;
    let stopped = false;
    // Returns false when the remaining lookups should not start.
    const lookupOne = async ([path, details]: (typeof queue)[number]) => {
      try {
        const response = await fetchGitHubResponse(fetcher, `https://api.github.com/repos/${path}`, headers, context);
        if (!response.ok || response.redirected || !response.body || lookupSignal.aborted) {
          cancelGitHubBody(response);
          if (response.status === 429 || (response.status === 403
            && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))) return false;
          return true;
        }
        const item = record(await readGitHubJson(response.body, context, deadline));
        if (!item || lookupSignal.aborted || performance.now() >= deadline) return true;
        if (details.kind === "release") {
          if (!matchesPublishedRelease(item, details)) return true;
          const body = releaseText(item.body, "body", token);
          if (lookupSignal.aborted || performance.now() >= deadline) return false;
          for (const { event, prerelease } of details.targets) {
            if (event.tag !== item.tag_name || (prerelease !== undefined && prerelease !== item.prerelease)
              || (event.action === "released" && item.prerelease) || (event.action === "prereleased" && !item.prerelease)) continue;
            event.releaseBody = body;
          }
        } else {
          const baseRepo = record(record(item.base)?.repo);
          if (item.number !== details.number || githubRepository(baseRepo?.full_name) !== details.repository) return true;
          const title = details.title ?? pullRequestText(item.title, "title", token);
          const body = details.pullRequestBody ?? pullRequestText(item.body, "body", token);
          if (lookupSignal.aborted || performance.now() >= deadline) return false;
          details.title = title;
          details.pullRequestBody = body;
          const references = relatedIssueNumbers(details.repository, item.body);
          if (references) details.relatedIssueNumbers = [...new Set([...details.relatedIssueNumbers ?? [], ...references])];
        }
      } catch {
        // Unavailable details leave the event usable as-is.
      }
      return true;
    };
    // A small worker pool starts lookups in queue order; a rate limit or expired budget stops new starts.
    const worker = async () => {
      while (!stopped && next < queue.length) {
        if (lookupSignal.aborted || performance.now() >= deadline) { stopped = true; break; }
        if (!await lookupOne(queue[next++])) stopped = true;
      }
    };
    await Promise.all(Array.from({ length: Math.min(detailLookupConcurrency, queue.length) }, worker));
  }
  signal.throwIfAborted();
  return projected.map(({ repo, event, details }) => {
    if (event.type !== "PullRequestEvent") return { repo, event };
    const { relatedIssueNumbers: _, ...original } = event;
    const related = details?.relatedIssueNumbers?.filter((number) => issues.get(details.repository)?.has(number));
    return { repo, event: {
      ...original, title: event.title ?? details?.title, pullRequestBody: event.pullRequestBody ?? details?.pullRequestBody,
      ...(related?.length && { relatedIssueNumbers: related }),
    } };
  });
}

export function discordText(content: string, limit = discordMessageLimit) {
  return content.length > limit ? `${content.slice(0, limit - 1).toWellFormed()}…` : content;
}

function digestInput(eventType: ProjectEvent["type"], events: DigestEvent[]): DigestInput {
  const byDate = events.toSorted((a, b) => Date.parse(b.event.at ?? "") - Date.parse(a.event.at ?? ""));
  const newEvents = byDate.slice(0, digestDetailLimit);
  if (newEvents.length === events.length) return { eventType, newEvents };

  const counts = new Map<string, { repo: string; count: number; url: string }>();
  for (const { repo, event } of byDate.slice(digestDetailLimit)) {
    const previous = counts.get(repo);
    if (previous) previous.count++;
    else counts.set(repo, { repo, count: 1, url: event.url });
  }
  return { eventType, newEvents, omitted: { total: events.length - newEvents.length, byRepository: [...counts.values()] } };
}

function digestFooter(omitted: DigestInput["omitted"]) {
  if (!omitted) return "";

  let footer = `\n\n另有 ${omitted.total} 条事件未逐条列出。`;
  const additionalRepos = (count: number) => count ? `\n及另外 ${count} 个仓库。` : "";
  let listed = 0;
  for (const { repo, count, url } of omitted.byRepository) {
    if (listed === digestFooterRepoLimit) break;
    const line = `\n- ${repo}：${count} 条，<${url}>`;
    const remaining = omitted.byRepository.length - listed - 1;
    if ((footer + line + additionalRepos(remaining)).length > digestFooterLimit) continue;
    footer += line;
    listed++;
  }
  return footer + additionalRepos(omitted.byRepository.length - listed);
}

function escapeReleaseMarkdown(text: string) {
  return text.replace(/[\\`*_~|[\]<>#]/g, "\\$&");
}

function releaseBlock(repo: string, event: ProjectEvent): ReleaseBlock {
  const { tag, actor, title, url, releaseBody } = event;
  const version = escapeReleaseMarkdown(`${repo}${tag ? ` ${tag}` : ""}`);
  const verb = event.action === "prereleased" || event.releasePrerelease ? "预发布" : "发布";
  const name = title && title !== tag ? `「${escapeReleaseMarkdown(title.replace(/\s+/g, " "))}」` : "";
  const source = actor && /^[a-z\d-]+(?:\[bot\])?$/i.test(actor) ? `（${escapeReleaseMarkdown(actor)}）` : "";
  return { label: `${version} ${verb}`, url, attribution: name + source, notes: releaseBody ?? "" };
}

function releaseMessage(releases: ReleaseBlock[], model: string, footer: string) {
  const minimumNotes = 80;
  const modelReserve = model ? Math.min(model.length, 400) + 2 : 0;
  const limit = discordMessageLimit - footer.length;
  const omitted = (count: number) => `另有 ${count} 次发布未逐条列出。`;
  // Treat each block as if it has a two-character separator after it.
  let remaining = limit - modelReserve + 2;
  const ordered = releases.toSorted((a, b) => Number(Boolean(b.notes)) - Number(Boolean(a.notes)));
  const selected = ordered.map((block) => ({ ...block, noteLimit: Math.min(block.notes.length, minimumNotes) }));
  const minimumBlockLength = (block: (typeof selected)[number]) => block.label.length + block.url.length + 5
    + (block.noteLimit ? 1 + block.noteLimit : 0);
  const required = selected.reduce((total, block) => total + minimumBlockLength(block), 0);
  if (required > remaining) remaining -= omitted(selected.length).length + 2;
  const fit = selected.filter((block) => {
    const length = minimumBlockLength(block);
    if (length > remaining) return false;
    remaining -= length;
    return true;
  });
  // Reserve the available model summary before spending space on longer excerpts and attribution.
  if (model) remaining = Math.max(0, remaining - (model.length + 2 - modelReserve));
  const expanded = fit.map((block, index) => {
    const extra = Math.min(block.notes.length - block.noteLimit, Math.floor(remaining / (fit.length - index)));
    remaining -= extra;
    return { ...block, noteLimit: block.noteLimit + extra };
  });
  const sections = expanded.map(({ label, url, attribution, notes, noteLimit }) => {
    const details = attribution.length <= remaining ? attribution : "";
    remaining -= details.length;
    const excerpt = notes.length > noteLimit ? `${releaseTextPrefix(notes, noteLimit - 1).trimEnd()}…` : notes;
    return `${label}${details}\n<${url}>${excerpt ? `\n${excerpt}` : ""}`;
  });
  if (fit.length < releases.length) sections.push(omitted(releases.length - fit.length));
  const body = sections.join("\n\n");
  return body + (model ? `\n\n${discordText(model, limit - body.length - 2)}` : "") + footer;
}

function summaryDraft(requestId: string, input: AnnouncementInput | DigestInput): { draft: SubmissionDraft; withReleaseNotes: boolean } {
  const events = "repository" in input ? input.newEvents.map((event) => ({ repo: input.repository, event })) : input.newEvents;
  const byRepository = new Map<string, ReleaseGroup>();
  const others = events.filter(({ repo, event }) => {
    const tag = event.tag;
    if (event.type !== "ReleaseEvent" || !isReleaseAnnouncement(event.action) || !githubRepository(repo) || (tag && !validReleaseTag(tag))) return true;
    const url = `https://github.com/${repo}${tag ? `/releases/tag/${encodeURIComponent(tag)}` : ""}`;
    if (event.url !== url) return true;
    const key = repo.toLowerCase();
    let group = byRepository.get(key);
    if (!group) {
      group = { repo, releases: [] };
      byRepository.set(key, group);
    }
    group.releases.push({ ...releaseBlock(repo, event), tag, at: event.at });
    return false;
  });
  const groups = [...byRepository.values()];
  for (const { releases } of groups) {
    const timestamp = ({ at }: GroupedRelease) => Date.parse(at ?? "") || 0;
    releases.sort((a, b) => (timestamp(a) - timestamp(b)) ||
      (a.tag ?? "").localeCompare(b.tag ?? "", "en", { numeric: true }));
  }
  const releaseGroups = groups.flatMap(({ repo, releases }, index) => {
    const notes = releases.flatMap((release) => release.notes ? [{ tag: release.tag, notes: release.notes }] : []);
    return notes.length ? [{ index, repo, notes }] : [];
  });
  const releaseInput = releaseGroups.length ? { releaseGroups } : undefined;
  const entry = groups.length ? { kind: ReleaseGroupsEntry.kind, data: { groups, hasOtherEvents: others.length > 0 } } : undefined;
  // Keep the prepared releases with the submission so both recovery paths use the same notes.
  if (entry && !releaseInput && !others.length) return { draft: { type: "write", requestId, entry }, withReleaseNotes: false };
  const modelEvents = others.map(({ repo, event }) => {
    const { releasePrerelease: _internal, ...projected } = event;
    return { repo, event: projected };
  });
  const modelInput = "repository" in input
    ? { ...input, newEvents: modelEvents.map(({ event }) => event), ...releaseInput }
    : { ...input, newEvents: modelEvents, ...releaseInput };
  return {
    draft: { type: "input", requestId, whenBusy: "reject", content: JSON.stringify(modelInput), entry },
    withReleaseNotes: Boolean(releaseInput),
  };
}

function releaseSummaryLine(value: unknown, limit: number) {
  const text = releaseText(value, "body")?.replace(/\bwww\.[^\s<>]+/gi, "").replace(/\s+/g, " ").trim();
  if (text && /\p{Script=Han}/u.test(text.replace(/\[(?:链接已省略|已隐藏)\]/g, ""))) {
    return discordText(escapeReleaseMarkdown(text), limit);
  }
}

function releaseGroupDetails(summary?: Record<string, unknown>) {
  const details: string[] = [];
  const overview = releaseSummaryLine(summary?.overview, 170);
  if (!overview) return summary?.noChanges === true ? [] : undefined;
  details.push(overview);
  for (const [key, title] of releaseSections) {
    const category = record(summary?.[key]);
    const items = Array.isArray(category?.items) ? category.items.flatMap((item) => releaseSummaryLine(item, 72) ?? []) : [];
    const top = [...new Set(items)].slice(0, 3);
    const other = releaseSummaryLine(category?.other, 100);
    if (other && !top.includes(other)) top.push(`其他：${other}`);
    if (top.length) details.push(`## ${title}\n${top.map((line) => `- ${line}`).join("\n")}`);
  }
  return details;
}

function readReleaseResponse(content: string) {
  if (!content.startsWith("{") && !content.startsWith("```")) return undefined;
  try {
    return record(JSON.parse(content.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, "$1")));
  } catch {
    return undefined;
  }
}

function readWrappedEvents(output: ReturnType<typeof readReleaseResponse>) {
  if (Array.isArray(output?.releaseSummaries)) return readString(output.otherEvents)?.trim() ?? "";
}

export function unwrapSavedEventSummary(content: string) {
  // Older mixed batches put release records before the model response.
  const wrapper = /(?:^|\n\n)((?:```(?:json)?[^\S\n]*\n\s*)?\{\s*"(?:releaseSummaries|otherEvents)"\s*:)/i.exec(content);
  if (!wrapper) return content;
  const start = wrapper.index + wrapper[0].length - wrapper[1].length;
  const prefix = content.slice(0, start);
  const releaseRecord = /^- .+ <https:\/\/github\.com\/[^/\s>]+\/[^/\s>]+\/releases(?:\/tag\/[^\s>]+)?>$/;
  const releaseNotice = /^另有 \d+ (?:次发布未逐条列出|个仓库的发布未列出)。$/;
  if (prefix) {
    const lines = prefix.trimEnd().split("\n");
    if (!lines[0].startsWith("## ") || !lines.some((line) => releaseRecord.test(line))
      || !lines.every((line) => !line || line.startsWith("## ") || releaseRecord.test(line) || releaseNotice.test(line))) return content;
  }
  const wrapped = content.slice(start);
  // Older digests appended the program-generated footer to the raw model response.
  const footerStart = wrapped.search(/\n\n另有 \d+ 条事件未逐条列出。/);
  const response = footerStart < 0 ? wrapped : wrapped.slice(0, footerStart);
  const output = readReleaseResponse(response);
  const markdown = readWrappedEvents(output);
  if (markdown === undefined && (output || !response.endsWith("…")
    || (response.startsWith("```") && response.includes("\n```")))) return content;
  // The durable response may still contain the full text when the cached digest was truncated.
  return markdown ? prefix + markdown + (footerStart < 0 ? "" : wrapped.slice(footerStart)) : null;
}

function renderReleaseSummary({ groups, hasOtherEvents }: { groups: ReleaseGroup[]; hasOtherEvents: boolean },
  content: string, footer: string, output?: Record<string, unknown>) {
  const hasReleaseNotes = groups.some(({ releases }) => releases.some(({ notes }) => notes));
  const otherEvents = hasReleaseNotes ? readString(output?.otherEvents)?.trim() ?? "" : content;
  if (hasOtherEvents && !otherEvents) return null;

  const summaries = new Map<number, string[]>();
  if (Array.isArray(output?.releaseSummaries)) {
    for (const item of output.releaseSummaries) {
      const summary = record(item);
      const index = readNumber(summary?.index);
      if (summary && index !== undefined && groups[index]?.releases.some(({ notes }) => notes) && !summaries.has(index)) {
        const details = releaseGroupDetails(summary);
        if (details) summaries.set(index, details);
      }
    }
  }

  if (groups.some(({ releases }, index) => releases.some(({ notes }) => notes) && !summaries.has(index))) return null;

  const otherReserve = hasOtherEvents ? Math.min(otherEvents.length, 400) + 2 : 0;
  const limit = discordMessageLimit - footer.length - otherReserve;
  const blocks = groups.map(({ repo, releases }, index) => {
    const tags = [...new Set(releases.flatMap(({ tag }) => tag ? [escapeReleaseMarkdown(tag)] : []))];
    const range = tags.length > 1 ? `${tags[0]} ~ ${tags.at(-1)}` : tags[0] ?? "发布";
    const header = `## ${escapeReleaseMarkdown(repo)} ${range}`;
    const sources = releases.map(({ label, attribution, url }) => `- ${label}${attribution} <${url}>`);
    return { header, sources, details: summaries.get(index) ?? [] };
  });
  const omitted = (count: number) => `另有 ${count} 个仓库的发布未列出。`;
  const sourceNotice = (count: number) => `另有 ${count} 次发布未逐条列出。`;
  const noticeLength = (count: number) => count > 0 ? sourceNotice(count).length + 1 : 0;
  const minimum = ({ header, sources }: (typeof blocks)[number]) => header.length + sources[0].length + 4 + noticeLength(sources.length - 1);
  let remaining = limit + 2;
  if (blocks.reduce((total, block) => total + minimum(block), 0) > remaining) remaining -= omitted(blocks.length).length + 2;
  const selected = blocks.filter((block) => {
    const length = minimum(block);
    if (length > remaining) return false;
    remaining -= length;
    return true;
  });
  const sections = selected.map(({ header, sources, details }, index) => {
    const reservedNotice = noticeLength(sources.length - 1);
    const budget = Math.floor(remaining / (selected.length - index));
    let used = 0;
    function fits(text: string, separator: number) {
      const length = text.length + separator;
      if (used + length > budget) return false;
      used += length;
      return true;
    }
    const body = details.filter((detail) => fits(detail, 2));
    const [first, ...rest] = sources;
    const allSourcesFit = rest.reduce((total, source) => total + source.length + 1, used) <= budget + reservedNotice;
    if (allSourcesFit) used -= reservedNotice;
    const last = rest.pop();
    const lastFits = last && fits(last, 1);
    const links = [first, ...rest.filter((source) => fits(source, 1))];
    if (lastFits) links.push(last);
    const missing = sources.length - links.length;
    if (missing) {
      links.push(sourceNotice(missing));
      used += noticeLength(missing) - reservedNotice;
    }
    remaining -= used;
    return [header, ...body, links.join("\n")].join("\n\n");
  });
  if (selected.length < blocks.length) sections.push(omitted(blocks.length - selected.length));
  const body = sections.join("\n\n");
  const other = hasOtherEvents ? discordText(otherEvents, discordMessageLimit - footer.length - body.length - 2) : "";
  return [body, other].filter(Boolean).join("\n\n") + footer;
}

const summaryStatuses = {
  opened: { icon: "🆕", verb: "新建", statistic: "新建" },
  reopened: { icon: "🔄", verb: "重新打开", statistic: "重新打开" },
  closed: { icon: "❌", verb: "关闭", statistic: "关闭" },
  completed: { icon: "✅", verb: "完成", statistic: "关闭" },
  merged: { icon: "🟣", verb: "合并", statistic: "合并" },
} as const;

type SummaryStatus = typeof summaryStatuses[keyof typeof summaryStatuses];

function eventSummaryStatus(event: ProjectEvent, isPR: boolean) {
  switch (event.action) {
    case "opened": return summaryStatuses.opened;
    case "reopened": return summaryStatuses.reopened;
    case "closed": return isPR ? (event.merged ? summaryStatuses.merged : summaryStatuses.closed) : summaryStatuses.completed;
    case "merged": return isPR ? summaryStatuses.merged : undefined;
  }
}

function correctSummaryFacts(content: string, input: string) {
  let events: DigestEvent[];
  try {
    const payload: AnnouncementInput | DigestInput | null = JSON.parse(input);
    if (!Array.isArray(payload?.newEvents)) return content;
    events = "repository" in payload ? payload.newEvents.map((event) => ({ repo: payload.repository, event })) : payload.newEvents;
  } catch {
    return content;
  }
  const countsByRepo = new Map(events.map(({ repo }) => [repo.toLowerCase(), new Map<string, number>()]));
  function count(repo: string, label: string) {
    const counts = countsByRepo.get(repo.toLowerCase());
    if (counts) counts.set(label, (counts.get(label) ?? 0) + 1);
  }

  const statusByUrl = new Map<string, { repo: string; type: "PR" | "Issue"; status: SummaryStatus; time: number; actor?: string }>();
  for (const { repo, event } of events) {
    if (event.type !== "PullRequestEvent" && event.type !== "IssuesEvent") continue;
    const isPR = event.type === "PullRequestEvent";
    const status = eventSummaryStatus(event, isPR);
    if (!status) continue;
    const time = Date.parse(event.at ?? "") || 0;
    const previous = statusByUrl.get(event.url);
    if (previous) {
      // An opening cannot supersede a closing. Reopening must be strictly later.
      if (status === summaryStatuses.opened) continue;
      if (time < previous.time && (status === summaryStatuses.reopened || previous.status !== summaryStatuses.opened)) continue;
      if (time === previous.time && (previous.status === summaryStatuses.merged
        || (status === summaryStatuses.reopened && previous.status !== summaryStatuses.opened))) continue;
    }
    statusByUrl.set(event.url, { repo, type: isPR ? "PR" : "Issue", status, time, actor: event.actor });
  }

  const linkedStatusLine = /^([ \t]*(?:- )?)(?:(?:🆕|🔄|❌|✅|🟣)[ \t　]+)?(?:`[^`\r\n]+`[ \t　]+)?(?:已)?(?:新建|重新打开|合并|关闭|完成)(?:了)?[ \t　]+(\[(?:PR|Issue) #\d+[^\r\n]*?\]\((https:\/\/github\.com\/[^\s)#]+)\))([^\r\n]*(?:\r?\n[ \t]*　[^\r\n]*)?)/gm;
  const clean = content.replace(/<!--[\s\S]*?-->/g, "");
  const renderedPulls = new Set([...clean.matchAll(linkedStatusLine)]
    .map(([, , , url]) => url).filter((url) => statusByUrl.get(url)?.type === "PR"));
  // GitHub uses #issuecomment for both Issues and PRs. Match the comment ID within its repo.
  const commentKey = (url: string) => url.toLowerCase()
    .replace(/\/(?:issues|pull)\/(\d+)\/?(#(?:issuecomment-\d+|discussion_r\d+))?$/, (_, number: string, anchor?: string) =>
      anchor ?? `/${number}`);
  const comments = new Map<string, ProjectEvent>();
  const commentsBySubject = new Map<string, ProjectEvent[]>();
  for (const { event } of events) {
    if (event.commentTarget !== "issue" && event.commentTarget !== "pull_request") continue;
    comments.set(commentKey(event.url), event);
    const subject = commentKey(event.url.split("#")[0]);
    const entries = commentsBySubject.get(subject) ?? [];
    if (!entries.some(({ url }) => url === event.url)) entries.push(event);
    commentsBySubject.set(subject, entries);
  }
  function sourceComment(url: string) {
    const key = commentKey(url);
    const candidates = commentsBySubject.get(key);
    return comments.get(key) ?? (candidates?.length === 1 ? candidates[0] : undefined);
  }
  const pullNotes = new Map<string, Map<string, string>>();
  const commentLine = /^[ \t]*(?:[-*] )?(💬[ \t　]+(`[^`\r\n]+`)[ \t　]+评论(?:了)?[ \t　]+)\[(?:PR|Issue) #\d+[^\]\r\n]*\]\((https:\/\/github\.com\/[^\s)]+)\)(.*)$/;
  const issueHeading = /^[ \t]*\[Issue #(\d+)([^\]\r\n]*)\]\((https:\/\/github\.com\/[^\s)]+)\)[ \t]*$/;
  const grouped = clean.split(/(\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)*|\r?\n(?=[ \t]*\[Issue #\d))/);
  const headingKey = (url: string) => commentKey((sourceComment(url)?.url ?? url).split("#")[0]);
  const headingCounts = new Map<string, number>();
  for (let index = 0; index < grouped.length; index += 2) {
    const heading = grouped[index].split(/\r?\n/, 1)[0].match(issueHeading);
    if (heading) {
      const key = headingKey(heading[3]);
      headingCounts.set(key, (headingCounts.get(key) ?? 0) + 1);
    }
  }
  const blocks: string[] = [];
  for (let index = 0; index < grouped.length; index += 2) {
    let movedComment = false;
    const lines = grouped[index].split(/\r?\n/).flatMap((line) => {
      const match = line.match(commentLine);
      if (!match) return [line];
      const [, prefix, author, url, text] = match;
      const event = sourceComment(url);
      if (event?.number === undefined) return [line];
      const isPR = event.commentTarget === "pull_request";
      const subject = event.url.split("#")[0];
      if (isPR && renderedPulls.has(subject)) {
        const notes = pullNotes.get(subject) ?? new Map<string, string>();
        if (text.trim()) notes.set(event.url, `💬 ${author} [评论](${event.url})${text}`);
        pullNotes.set(subject, notes);
        movedComment = true;
        return [];
      }
      const indent = isPR ? "" : line.slice(0, line.indexOf(prefix));
      return [`${indent}${prefix}[${isPR ? "PR" : "Issue"} #${event.number}](${event.url})${text}`];
    });
    const heading = lines[0]?.match(issueHeading);
    if (heading) {
      const [, number, title, url] = heading;
      const event = sourceComment(url);
      const key = headingKey(url);
      const copies = headingCounts.get(key) ?? 0;
      const confirmedIssue = statusByUrl.get(url.split("#")[0])?.type === "Issue"
        || commentsBySubject.get(key)?.[0]?.commentTarget === "issue";
      const issueComment = event?.commentTarget === "pull_request"
        ? lines.slice(1).map((line) => line.match(commentLine)?.[3]).filter((link) => link !== undefined)
          .map(sourceComment).find((comment) => comment?.commentTarget === "issue" && String(comment.number) === number)
        : event;
      if ((event?.commentTarget === "pull_request" && !issueComment)
        || (movedComment && lines.length === 1 && (copies > 1 || !confirmedIssue))) {
        lines.shift();
        headingCounts.set(key, copies - 1);
      } else if (issueComment?.commentTarget === "issue" && issueComment.number !== undefined) {
        lines[0] = `[Issue #${issueComment.number}${String(issueComment.number) === number ? title : ""}](${issueComment.url})`;
      }
    }
    if (lines.length) blocks.push(lines.join("\n"), grouped[index + 1] ?? "");
  }
  const corrected = blocks.join("").trimEnd()
    .replace(linkedStatusLine, (line, indent: string, link: string, url: string, tail: string) => {
      const fact = statusByUrl.get(url);
      if (!fact) return line;
      const actor = fact.actor && /^[a-z\d-]+(?:\[bot\])?$/i.test(fact.actor) ? `\`${fact.actor}\` ` : "";
      const notes = [...pullNotes.get(url)?.values() ?? []].map((note) => `\n${indent.endsWith("- ") ? indent.slice(0, -2) + "  " : indent}　${note}`).join("");
      pullNotes.delete(url);
      return `${indent}${fact.status.icon} ${actor}${fact.status.verb} ${link}${tail}${notes}`;
    });
  for (const type of ["PR", "Issue"]) {
    for (const fact of statusByUrl.values()) {
      if (fact.type === type) count(fact.repo, `个 ${type} ${fact.status.statistic}`);
    }
  }
  const commentsByUrl = new Map(events.flatMap(({ repo, event }) => event.commentTarget === "issue" ? [[event.url, repo.toLowerCase()]] : []));
  const countedComments = new Set<string>();
  // Only a comment-only Issue group heading counts. Individual comment lines do not.
  for (const [, url, subject] of corrected.matchAll(/^[ \t]*\[Issue #\d+[^\n]*?\]\(((https:\/\/github\.com\/[^\s)#]+)#issuecomment-\d+)\)$/gm)) {
    const repo = commentsByUrl.get(url);
    if (!repo || statusByUrl.has(subject) || countedComments.has(subject)) continue;
    countedComments.add(subject);
    count(repo, "个 Issue 仅评论");
  }
  const otherSeen = new Set<string>();
  for (const { repo, event } of events) {
    const label = event.type === "PushEvent" ? "次推送" : event.type === "ReleaseEvent" && isReleaseAnnouncement(event.action) ? "次版本发布" : undefined;
    const key = event.type === "PushEvent" ? event.id : event.url;
    if (!label || otherSeen.has(key)) continue;
    otherSeen.add(key);
    count(repo, label);
  }
  return corrected.replace(/^## +([^\s]+)[ \t　]+(\S.*)$/gm, (line, repo: string, statistics: string) => {
    const counts = countsByRepo.get(repo.toLowerCase());
    if (!counts || !/(?:\d+\s*[个次条]|\b(?:PR|Issue)\b.*\d)/i.test(statistics)) return line;
    const heading = `## ${repo}`;
    if (!counts.size) return heading;
    return `${heading}　${[...counts].map(([label, total]) => `${total} ${label}`).join(" · ")}`;
  });
}

async function summaryText(tx: Tx, result: SubmissionRecord, purpose: ProjectPurpose, footer?: string) {
  if (result.status !== "done" || result.type === "continue") return null;
  const release = await tx.entry(ReleaseSummaryEntry, result.entry);
  const releaseGroups = await tx.entry(ReleaseGroupsEntry, result.entry);
  if (result.type === "write") {
    if (releaseGroups) return renderReleaseSummary(releaseGroups.data, "", footer ?? "");
    return release ? releaseMessage(release.data, "", footer ?? "") : null;
  }
  const entry = await tx.entry(AssistantEntry, result.answer);
  const message = entry?.model?.[0];
  const response = message?.role === "assistant"
    ? message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim() : "";
  const summary = purpose === "announce" || purpose === "digest";
  const output = summary ? readReleaseResponse(response) : undefined;
  const wrappedEvents = readWrappedEvents(output);
  const modelContent = wrappedEvents ?? response;
  const input = summary ? (releaseGroups ?? release ?? await tx.entry(UserEntry, result.entry))?.model?.[0] : undefined;
  const content = input?.role === "user" && typeof input.content === "string"
    ? correctSummaryFacts(modelContent, input.content) : modelContent;
  if (releaseGroups) {
    const releaseOutput = wrappedEvents === undefined ? output : { ...output, otherEvents: content };
    return renderReleaseSummary(releaseGroups.data, content, footer ?? "", releaseOutput);
  }
  if (!content) return null;
  if (release) return releaseMessage(release.data, content, footer ?? "");
  return footer === undefined ? content : discordText(content, discordMessageLimit - footer.length) + footer;
}

const LegacyConversations = defineDoc<Record<string, ConversationId>>({
  kind: "discord.ask-conversations",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => false,
});

const SessionConversation = defineDocFamily<{ id: ConversationId | null }, null>({
  kind: "discord.session-conversation",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ id: null }),
  checkpointWhen: () => true,
});

export async function openProjectAgent({ statePath, models, modelRefs, prompts, github }: AgentOptions) {
  const host = new AbortController();
  const scopes = new Map<ConversationId, GitHubAskScope>();
  const summaryAdmissions = new Map<string, Promise<SubmissionId>>();
  const { extension, tools } = githubAskTools(scopes, host.signal, github);
  const registry = createRegistry();
  registry.install(extension);
  const storage = await openNodeSqliteStorage(statePath);
  const harness = await Harness.open(storage, { models, registry, settings: { extensions: [] } }, BACKGROUND_CONTEXT);
  const root = await harness.root(BACKGROUND_CONTEXT);
  const legacyConversations = await harness.snapshot(LegacyConversations, root.id, BACKGROUND_CONTEXT);
  harness.resume();

  async function stopAsk(conversationId: ConversationId, submissionId: SubmissionId) {
    const context = BACKGROUND_CONTEXT;
    const submission = await harness.submission(submissionId, context);
    if (await submission?.abort(context) !== "already_placed") return;
    for (;;) {
      const live = await harness.snapshot(LiveDoc, conversationId, context);
      if (!live?.run?.inputs.includes(submissionId)) return;
      const { taskId } = live.run;
      // Abort only this generation, even if a later request has started by the time the abort runs.
      await harness.abortTask(taskId, context);
      await harness.waitForTask(taskId, context);
    }
  }

  async function run({ sessionKey, requestId, input, signal, purpose, ask, footer }: AgentRequest & {
    sessionKey: string;
    input: AskInput | (() => Promise<AnnouncementInput | DigestInput>);
    purpose: ProjectPurpose;
    footer?: string;
    ask?: Pick<AskRequest, "onCancellation"> & { repos?: readonly string[] };
  }) {
    const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
    const configuration = (withReleaseNotes = false) => ({
      model: modelRefs[purpose === "ask-general" ? "ask" : purpose], instructions: projectInstructions(prompts, purpose, withReleaseNotes),
      extensions: ask?.repos ? [extension] : [], tools: ask?.repos ? tools : [],
    });
    const id = await root.commit(async (tx) => {
      const session = await tx.doc(SessionConversation, sessionKey, null);
      if (session.id) return session.id;
      if (purpose === "ask" && legacyConversations && Object.hasOwn(legacyConversations, sessionKey)) {
        const legacyId = legacyConversations[sessionKey];
        if (Number.isSafeInteger(legacyId) && legacyId > root.id && await tx.conversation(legacyId)) {
          session.id = legacyId;
          return legacyId;
        }
        console.warn(`Pi Durable 旧会话索引指向不存在的会话 (${sessionKey})`);
      }
      const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });
      session.id = id;
      return id;
    }, context);
    const conversation = await harness.conversation(id, context);
    if (!conversation) throw new Error("找不到对应的 Pi Durable 会话");
    const draft = (value: AskInput | AnnouncementInput | DigestInput): SubmissionDraft => ({
      type: "input", requestId, whenBusy: "reject", content: JSON.stringify(value),
    });
    const lifetime = new AbortController();
    let scope: GitHubAskScope | undefined;
    let admittedSubmissionId: SubmissionId | undefined;
    try {
      let submission;
      if (typeof input !== "function") {
        const repos = ask?.repos && new Set(ask.repos.map((repo) => repo.toLowerCase()));
        const submissionId = await conversation.commit(async (tx) => {
          const existing = await tx.submissionByRequest(id, requestId);
          if (existing) return existing.id;
          const submissionId = await conversation.admit(tx, draft(input));
          await configure(tx, id, configuration());
          signal.throwIfAborted();
          admittedSubmissionId = submissionId;
          if (repos) {
            // The run can start on publication, before commit() returns to this caller.
            scope = { submissionId, repos, signal: AbortSignal.any([signal, lifetime.signal]), gets: 0 };
            scopes.set(id, scope);
          }
          return submissionId;
        }, context);
        submission = await harness.submission(submissionId, context);
        if (!submission) throw new Error("找不到对应的 Pi Durable 提交");
      } else {
        signal.throwIfAborted();
        const key = `${id}:${requestId}`;
        const pending = summaryAdmissions.get(key);
        let submissionId: SubmissionId;
        if (pending) {
          submissionId = await awaitWithContext(pending, context);
        } else {
          // The first caller owns preparation. Other callers can stop waiting independently.
          const admission = Promise.resolve().then(async () => {
            const existingId = await conversation.commit(async (tx) => (await tx.submissionByRequest(id, requestId))?.id, context);
            if (existingId !== undefined) return existingId;
            const value = await input();
            signal.throwIfAborted();
            return conversation.commit(async (tx) => {
              const existing = await tx.submissionByRequest(id, requestId);
              if (existing) return existing.id;
              const { draft, withReleaseNotes } = summaryDraft(requestId, value);
              const submissionId = await conversation.admit(tx, draft);
              // An empty session recovered after an upgrade needs the current input format and prompt.
              await configure(tx, id, configuration(withReleaseNotes));
              signal.throwIfAborted();
              return submissionId;
            }, context);
          });
          summaryAdmissions.set(key, admission);
          try {
            submissionId = await admission;
          } finally {
            if (summaryAdmissions.get(key) === admission) summaryAdmissions.delete(key);
          }
        }
        submission = await harness.submission(submissionId, context);
        if (!submission) throw new Error("找不到对应的 Pi Durable 提交");
      }
      const result = await submission.wait(context);
      signal.throwIfAborted();
      return await conversation.commit((tx) => summaryText(tx, result, purpose, footer), context);
    } catch (error) {
      if (signal.aborted && admittedSubmissionId !== undefined) {
        const submissionId = admittedSubmissionId;
        const stop = () => stopAsk(id, submissionId);
        if (ask?.onCancellation) ask.onCancellation(stop);
        else await stop();
      }
      throw error;
    } finally {
      lifetime.abort();
      if (scope && scopes.get(id) === scope) scopes.delete(id);
    }
  }

  async function findGeneration(generation: SummaryGeneration, context: Context) {
    const session = await harness.snapshot(SessionConversation, generationSessionKey(generation), context);
    if (!session?.id) return;
    const conversation = await harness.conversation(session.id, context);
    if (!conversation) throw new Error("找不到对应的 Pi Durable 摘要会话");
    return conversation;
  }

  return {
    ask: (request: AskRequest) => {
      const { question, replyHistory, onCancellation } = request;
      const repository = request.mode === "repository";
      return run({
        ...request,
        input: repository ? { question, githubSnapshot: request.snapshot, replyHistory } : { question, replyHistory },
        purpose: repository ? "ask" : "ask-general",
        ask: { repos: repository ? request.repos : undefined, onCancellation },
      });
    },
    summarize: ({ repo, events, batchId, attempt, lookupDetails = false, ...request }: SummarizeRequest) => run({
      ...request,
      sessionKey: generationSessionKey({ kind: "announce", batchId, attempt }),
      input: async () => {
        const signal = AbortSignal.any([request.signal, host.signal]);
        const entries = await prepareSummaryDetails(events.map((event) => ({ repo, event })), signal, lookupDetails, github);
        return { repository: repo, newEvents: entries.map(({ event }) => event) };
      },
      purpose: "announce",
    }),
    summarizeDigest: ({ channelId, batchId, attempt, eventType, events, lookupDetails = false, ...request }: SummarizeDigestRequest) => {
      const input = digestInput(eventType, events);
      return run({
        ...request,
        sessionKey: generationSessionKey({ kind: "digest", channelId, batchId, attempt }),
        input: async () => {
          const signal = AbortSignal.any([request.signal, host.signal]);
          return { ...input, newEvents: await prepareSummaryDetails(input.newEvents, signal, lookupDetails, github) };
        },
        purpose: "digest",
        footer: digestFooter(input.omitted),
      });
    },
    async inspectGeneration(generation: SummaryInput, signal: AbortSignal): Promise<SummaryInspection> {
      const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
      const conversation = await findGeneration(generation, context);
      if (!conversation) return { status: "missing" };
      const footer = generation.kind === "digest" ? digestFooter(digestInput(generation.eventType, generation.events).omitted) : undefined;
      return conversation.commit<SummaryInspection>(async (tx) => {
        const submission = await tx.submissionByRequest(conversation.id, summaryRequestId(generation.batchId, generation.attempt));
        if (!submission) return { status: "missing" };
        if (submission.status === "queued" || submission.status === "placed") return { status: "running" };
        return { status: "settled", content: await summaryText(tx, submission, generation.kind, footer) };
      }, context);
    },
    async abortGeneration(generation: SummaryGeneration, signal: AbortSignal) {
      const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
      const conversation = await findGeneration(generation, context);
      await conversation?.abort(context);
      signal.throwIfAborted();
    },
    close: () => {
      host.abort();
      return harness.close(BACKGROUND_CONTEXT);
    },
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return undefined;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
}

function positiveNumber(value: unknown) {
  const number = readNumber(value);
  if (number !== undefined && number > 0) return number;
}

function commitSha(value: unknown): string | undefined {
  const sha = readString(value);
  return sha && /^[0-9a-f]{40}$/i.test(sha) && !/^0+$/.test(sha) ? sha : undefined;
}

function summarizeEvent(repo: string, value: unknown, includeAnnouncementDetails: boolean, token?: string): ProjectEvent | undefined {
  const event = record(value);
  const id = readString(event?.id);
  const data = record(event?.payload);
  if (!event || !id || !data) return undefined;

  const base = `https://github.com/${repo}`;
  const info = {
    id,
    at: readString(event.created_at),
    actor: readString(record(event.actor)?.login),
    action: readString(data.action),
  };
  const type = event.type;
  switch (type) {
    case "PushEvent": {
      const head = commitSha(data.head);
      const before = commitSha(data.before);
      let url = base;
      if (head) url = before ? `${base}/compare/${before}...${head}` : `${base}/commit/${head}`;
      return { ...info, type, ref: readString(data.ref), url };
    }
    case "PullRequestEvent": {
      const pr = record(data.pull_request);
      const number = readNumber(data.number) ?? readNumber(pr?.number);
      return {
        ...info,
        type,
        number,
        title: includeAnnouncementDetails ? pullRequestText(pr?.title, "title", token) : readString(pr?.title),
        ...(includeAnnouncementDetails && {
          pullRequestBody: pullRequestText(pr?.body, "body", token),
          relatedIssueNumbers: relatedIssueNumbers(repo, pr?.body),
        }),
        merged: info.action === "merged" ? true : typeof pr?.merged === "boolean" ? pr.merged : undefined,
        url: number === undefined ? base : `${base}/pull/${number}`,
      };
    }
    case "IssuesEvent": {
      const issue = record(data.issue);
      const number = readNumber(issue?.number);
      return { ...info, type, number, title: readString(issue?.title), url: number === undefined ? base : `${base}/issues/${number}` };
    }
    case "IssueCommentEvent":
    case "PullRequestReviewCommentEvent":
    case "CommitCommentEvent": {
      const comment = record(data.comment);
      const commentId = readNumber(comment?.id);
      const commentBody = readString(comment?.body)?.trim().slice(0, 1000).toWellFormed() || undefined;
      if (type === "CommitCommentEvent") {
        const sha = commitSha(comment?.commit_id);
        const url = sha ? `${base}/commit/${sha}${commentId === undefined ? "" : `#commitcomment-${commentId}`}` : base;
        return { ...info, type, url, commentBody, commentTarget: "commit" };
      }
      const isReview = type === "PullRequestReviewCommentEvent";
      const subject = record(isReview ? data.pull_request : data.issue);
      const isPullRequest = isReview || Boolean(record(subject?.pull_request));
      const number = readNumber(subject?.number);
      const anchor = commentId === undefined ? "" : isReview ? `#discussion_r${commentId}` : `#issuecomment-${commentId}`;
      const url = number === undefined ? base : `${base}/${isPullRequest ? "pull" : "issues"}/${number}${anchor}`;
      return {
        ...info, type, url, number, commentBody,
        title: readString(subject?.title),
        commentTarget: isPullRequest ? "pull_request" : "issue",
        filePath: isReview ? readString(comment?.path) : undefined,
      };
    }
    case "ReleaseEvent": {
      const release = record(data.release);
      const tag = readString(release?.tag_name);
      const includeDetails = includeAnnouncementDetails && isReleaseAnnouncement(info.action);
      return {
        ...info, type, tag, title: includeDetails ? releaseText(release?.name, "title", token) : readString(release?.name),
        url: tag ? `${base}/releases/tag/${encodeURIComponent(tag)}` : base,
        ...(includeDetails && {
          releaseBody: releaseText(release?.body, "body", token), releaseId: positiveNumber(release?.id),
          releasePrerelease: typeof release?.prerelease === "boolean" ? release.prerelease : undefined,
        }),
      };
    }
    default:
      return undefined;
  }
}

export async function fetchProjectActivity(
  repos: readonly string[],
  { signal, token, limit = 30, includeAnnouncementDetails = false, fetcher = fetch }: FetchOptions = {},
): Promise<ProjectSnapshot> {
  const headers = githubHeaders(token);
  const repositories = await Promise.all(repos.map(async (repo) => {
    try {
      const response = await fetcher(`https://api.github.com/repos/${repo}/events?per_page=${limit}`, {
        headers,
        redirect: "error",
        signal,
      });
      if (!response.ok) return { repo, unavailable: `HTTP ${response.status}` };
      const payload: unknown = await response.json();
      if (!Array.isArray(payload)) return { repo, unavailable: "Unexpected GitHub response" };
      const events = payload.map((event: unknown) => summarizeEvent(repo, event, includeAnnouncementDetails, token)).filter((event) => event !== undefined);
      return { repo, events };
    } catch {
      return { repo, unavailable: "GitHub request failed" };
    }
  }));
  return { fetchedAt: new Date().toISOString(), repositories };
}
