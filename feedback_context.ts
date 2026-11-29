import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { MessageType } from "discord.js";
import type { ReplyMessage } from "./discord_reply.ts";
import { cancelGitHubBody, fetchGitHubResponse, githubHeaders, readGitHubJson, type GitHubRestOptions } from "./github_rest.ts";

const releaseLink = /(?:^|[\s<(\[：:，。；！？、（【「『])(https:\/\/github\.com\/([a-z\d-]+\/[a-z\d_.-]+)\/releases\/tag\/([a-z\d._+/%-]+))(?=$|[\s<>)\],;!，。；：！？、】）》」』])/gi;
const releaseTag = /(?<![\w.+/-])v?\d+\.\d+(?:\.\d+)?(?:-[\w-]+(?:\.[\w-]+)*)?(?:\+[\w-]+(?:\.[\w-]+)*)?(?![\w+/-]|\.[\w.+/-])/gi;
export type AnnouncementRelease = { repo: string; tag?: string; url?: string; sourceLinks: string[] };

function escapePattern(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function repositoryPattern(repo: string) {
  return new RegExp(`(?<![\\w./-])${escapePattern(repo)}(?![\\w./-])`, "i");
}

export function isReleaseBroadcast(message: ReplyMessage, repos: readonly string[]) {
  // The publisher posts channel messages. Question answers and receipts are Discord replies.
  if (!repos.length || message.type !== MessageType.Default || message.reference || feedbackReceipt(message.content)) return false;
  return repos.some((repo) => repositoryPattern(repo).test(message.content)) && /发布|发版|\brelease(?:d|s)?\b/iu.test(message.content) ||
    repos.some((repo) => new RegExp(`https://github\\.com/${escapePattern(repo)}/releases/tag/`, "i").test(message.content));
}

export function announcementReleases(message: ReplyMessage, repos: readonly string[]) {
  if (!isReleaseBroadcast(message, repos)) return [];
  const repositories = new Set(repos.map((repo) => repo.toLowerCase()));
  const releases = new Map<string, AnnouncementRelease>();
  function add(repo: string, tag?: string, link?: string) {
    if (!repositories.has(repo)) return;
    const url = tag ? `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}` : undefined;
    const key = url ?? repo;
    const match = releases.get(key);
    if (match && link) match.sourceLinks.push(link);
    else if (!match) releases.set(key, { repo, tag, url, sourceLinks: link ? [link] : [] });
  }
  for (const [, link, path, encodedTag] of message.content.matchAll(releaseLink)) {
    try {
      const tag = decodeURIComponent(encodedTag.replace(/\.+$/, ""));
      if (/^[a-z\d._+][a-z\d._+/-]{0,127}$/i.test(tag) && tag.split("/").every((part) => part && part !== "." && part !== "..")) {
        add(path.toLowerCase(), tag, link);
      }
    } catch {
      // A malformed link cannot supply a Release identity.
    }
  }
  for (const line of message.content.split("\n")) {
    if (!/发布|发版|\brelease(?:d)?\b/iu.test(line) || Array.from(line.matchAll(releaseLink)).length) continue;
    const text = line.replace(/https?:\/\/[^\s<>)\]]+/gi, "");
    for (const repo of repositories) {
      if (!repositoryPattern(repo).test(text)) continue;
      const tags = [...text.matchAll(releaseTag)].map(([tag]) => tag);
      if (tags.length) for (const tag of tags) add(repo, tag);
      else if (![...releases.values()].some((release) => release.repo === repo)) add(repo);
    }
  }
  return [...releases.values()].filter((release, _index, all) => release.tag || !all.some((candidate) => candidate.repo === release.repo && candidate.tag));
}

export function selectAnnouncementRelease(releases: readonly AnnouncementRelease[], authored: string) {
  if (releases.length === 1) return releases[0];
  const byTag = releases.filter(({ tag }) => tag && new RegExp(`(?<![\\w.+/-])${escapePattern(tag)}(?![\\w+/-]|\\.[\\w.+/-])`, "i").test(authored));
  if (byTag.length === 1) return byTag[0];
  const candidates = (byTag.length ? byTag : releases).filter(({ repo }) => repositoryPattern(repo).test(authored));
  if (candidates.length === 1) return candidates[0];
}

export async function readFeedbackGitHub(path: string, signal: AbortSignal, { token, fetcher = fetch }: GitHubRestOptions) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  const context = withAbortSignal(deadline, BACKGROUND_CONTEXT);
  try {
    const response = await fetchGitHubResponse(fetcher, `https://api.github.com/repos/${path}`, githubHeaders(token), context);
    if (!response.ok || response.redirected || !response.body || deadline.aborted) {
      cancelGitHubBody(response);
      return;
    }
    const result = await readGitHubJson(response.body, context);
    if (!deadline.aborted && result && typeof result === "object" && !Array.isArray(result)) return result as Record<string, unknown>;
  } catch {
    // A failed or interrupted lookup leaves its source unavailable.
  }
}

export async function readFeedbackRelease(release: AnnouncementRelease, signal: AbortSignal, options: GitHubRestOptions) {
  if (!release.tag) return;
  const result = await readFeedbackGitHub(`${release.repo}/releases/tags/${encodeURIComponent(release.tag)}`, signal, options);
  if (result?.tag_name !== release.tag || result.draft !== false || typeof result.published_at !== "string" ||
    !Number.isFinite(Date.parse(result.published_at)) || typeof result.html_url !== "string") return;
  const match = /^https:\/\/github\.com\/([a-z\d-]+\/[a-z\d_.-]+)\/releases\/tag\/([^?#]+)$/i.exec(result.html_url);
  if (!match || match[1].toLowerCase() !== release.repo) return;
  try {
    if (decodeURIComponent(match[2]) === release.tag) return { notes: typeof result.body === "string" ? result.body : undefined };
  } catch {
    // A malformed Release URL does not establish its identity.
  }
}

export function feedbackReceipt(content: string) {
  const firstLine = content.split("\n", 1)[0];
  const match = /^已提交 GitHub Issue：https:\/\/github\.com\/([a-z\d-]+\/[a-z\d_.-]+)\/issues\/([1-9]\d*)$/i.exec(firstLine);
  if (!match) return;
  const number = Number(match[2]);
  if (Number.isSafeInteger(number)) return { repo: match[1].toLowerCase(), number, legacy: firstLine === content };
}

export function discordMessageLink(guildId: string, { channelId, id }: ReplyMessage) {
  if ([guildId, channelId, id].every((part) => /^\d{17,20}$/.test(part))) return `https://discord.com/channels/${guildId}/${channelId}/${id}`;
}
