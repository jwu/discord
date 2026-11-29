import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
import { AssistantEntry, configure, createRegistry, defineDoc, defineDocFamily, defineEntry, Harness, LiveDoc, type ConversationId, type SubmissionDraft, type SubmissionId, type SubmissionRecord, type Tx } from "@earendil-works/pi-durable";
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
  github?: GitHubRestOptions;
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

const detailLookupLimit = 4;
const detailLookupMs = 2_000;
const discordMessageLimit = 1900;
const digestDetailLimit = 50;
const digestFooterRepoLimit = 10;
const digestFooterLimit = 1000;

type PullRequestDetails = Pick<ProjectEvent, "title" | "pullRequestBody">;
type PullRequestLookup = PullRequestDetails & { kind: "pull"; repository: string; number: number };
type ReleaseLookup = { kind: "release"; repository: string; id?: number; targets: { event: ProjectEvent; prerelease?: boolean }[] };

type ReleaseBlock = { label: string; url: string; attribution: string; notes: string };
const ReleaseSummaryEntry = defineEntry<ReleaseBlock[]>("discord.release-summary");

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
  { token, fetcher = fetch }: GitHubRestOptions = {}) {
  signal.throwIfAborted();
  const lookups = new Map<string, PullRequestLookup | ReleaseLookup>();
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
      details = pull;
    }
    return { repo, event: { ...event, title, pullRequestBody: body }, details };
  });

  const missing = lookup ? [...lookups].filter(([, details]) =>
    details.kind === "release" || !details.title || !details.pullRequestBody) : [];
  if (missing.length) {
    // Give pending release notes the first request, then keep the rest in event order.
    const firstRelease = missing.findIndex(([, details]) => details.kind === "release");
    if (firstRelease > 0) missing.unshift(...missing.splice(firstRelease, 1));
    const deadline = performance.now() + detailLookupMs;
    const lookupSignal = AbortSignal.any([signal, AbortSignal.timeout(detailLookupMs)]);
    const context = withAbortSignal(lookupSignal, BACKGROUND_CONTEXT);
    const headers = githubHeaders(token);
    for (const [path, details] of missing.slice(0, detailLookupLimit)) {
      if (lookupSignal.aborted || performance.now() >= deadline) break;
      try {
        const response = await fetchGitHubResponse(fetcher, `https://api.github.com/repos/${path}`, headers, context);
        if (!response.ok || response.redirected || !response.body || lookupSignal.aborted) {
          cancelGitHubBody(response);
          if (response.status === 429 || (response.status === 403
            && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")))) break;
          continue;
        }
        const item = record(await readGitHubJson(response.body, context, deadline));
        if (!item || lookupSignal.aborted || performance.now() >= deadline) continue;
        if (details.kind === "release") {
          if (!matchesPublishedRelease(item, details)) continue;
          const body = releaseText(item.body, "body", token);
          if (lookupSignal.aborted || performance.now() >= deadline) break;
          for (const { event, prerelease } of details.targets) {
            if (event.tag !== item.tag_name || (prerelease !== undefined && prerelease !== item.prerelease)
              || (event.action === "released" && item.prerelease) || (event.action === "prereleased" && !item.prerelease)) continue;
            event.releaseBody = body;
          }
        } else {
          const baseRepo = record(record(item.base)?.repo);
          if (item.number !== details.number || githubRepository(baseRepo?.full_name) !== details.repository) continue;
          const title = details.title ?? pullRequestText(item.title, "title", token);
          const body = details.pullRequestBody ?? pullRequestText(item.body, "body", token);
          if (lookupSignal.aborted || performance.now() >= deadline) break;
          details.title = title;
          details.pullRequestBody = body;
        }
      } catch {
        // Unavailable details leave the event usable as-is.
      }
    }
  }
  signal.throwIfAborted();
  return projected.map(({ repo, event, details }) => details ? {
    repo, event: { ...event, title: event.title ?? details.title, pullRequestBody: event.pullRequestBody ?? details.pullRequestBody },
  } : { repo, event });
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
  const notes = releaseBody?.split("\n").filter((line) => releaseNoteKind(line) === "detail")
    .map((line) => line.replace(/^ {0,3}#{1,6}[\t ]+(.+?)(?:[\t ]+#+[\t ]*)?$/, "$1")).join("\n") ?? "";
  return { label: `${version} ${verb}`, url, attribution: name + source, notes: escapeReleaseMarkdown(notes) };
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

function summaryDraft(requestId: string, input: AnnouncementInput | DigestInput): SubmissionDraft {
  const events = "repository" in input ? input.newEvents.map((event) => ({ repo: input.repository, event })) : input.newEvents;
  const releases: ReleaseBlock[] = [];
  const others = events.filter(({ repo, event }) => {
    const tag = event.tag;
    if (event.type !== "ReleaseEvent" || !isReleaseAnnouncement(event.action) || !githubRepository(repo) || (tag && !validReleaseTag(tag))) return true;
    const url = `https://github.com/${repo}${tag ? `/releases/tag/${encodeURIComponent(tag)}` : ""}`;
    if (event.url !== url) return true;
    releases.push(releaseBlock(repo, event));
    return false;
  });
  const entry = releases.length ? { kind: ReleaseSummaryEntry.kind, data: releases } : undefined;
  // Keep the prepared releases with the submission so both recovery paths use the same notes.
  if (entry && !others.length) return { type: "write", requestId, entry };
  const modelEvents = (entry ? others : events).map(({ repo, event }) => {
    const { releasePrerelease: _internal, ...projected } = event;
    return { repo, event: projected };
  });
  const modelInput = "repository" in input ? { ...input, newEvents: modelEvents.map(({ event }) => event) } : { ...input, newEvents: modelEvents };
  return { type: "input", requestId, whenBusy: "reject", content: JSON.stringify(modelInput), entry };
}

async function summaryText(tx: Tx, result: SubmissionRecord, footer?: string) {
  if (result.status !== "done" || result.type === "continue") return null;
  const release = await tx.entry(ReleaseSummaryEntry, result.entry);
  if (result.type === "write") return release ? releaseMessage(release.data, "", footer ?? "") : null;
  const entry = await tx.entry(AssistantEntry, result.answer);
  const message = entry?.model?.[0];
  if (message?.role !== "assistant") return null;
  const content = message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n").trim();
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
    const configuration = {
      model: modelRefs[purpose === "ask-general" ? "ask" : purpose], instructions: projectInstructions(prompts, purpose),
      extensions: ask?.repos ? [extension] : [], tools: ask?.repos ? tools : [],
    };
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
      // A reattached batch keeps the configuration stored with its attempt.
      if (!ask) await configure(tx, id, configuration);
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
          await configure(tx, id, configuration);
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
            return (await conversation.submit(summaryDraft(requestId, value), context)).id;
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
      return await conversation.commit((tx) => summaryText(tx, result, footer), context);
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
        return { status: "settled", content: await summaryText(tx, submission, footer) };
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
        ...(includeAnnouncementDetails && { pullRequestBody: pullRequestText(pr?.body, "body", token) }),
        merged: typeof pr?.merged === "boolean" ? pr.merged : undefined,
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
