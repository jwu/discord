import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, parse } from "node:path";
import type { ProjectEvent } from "./project_agent.ts";

const announcementEventTypes = {
  push: "PushEvent",
  issues: "IssuesEvent",
  pull_request: "PullRequestEvent",
  release: "ReleaseEvent",
  issue_comment: "IssueCommentEvent",
  pull_request_review_comment: "PullRequestReviewCommentEvent",
  commit_comment: "CommitCommentEvent",
} as const satisfies Record<string, ProjectEvent["type"]>;

export const defaultAnnouncementTypes = [
  announcementEventTypes.push, announcementEventTypes.issues,
  announcementEventTypes.pull_request, announcementEventTypes.release,
] as const;

export type ProjectChannel = {
  repos: readonly string[];
  announcementTypes?: readonly ProjectEvent["type"][];
  announcementIntervals?: ReadonlyMap<ProjectEvent["type"], number | null>;
  pollIntervalSeconds: number;
  feedStatePath: string;
  askScope: string;
};

function parseIntervalSeconds(value: unknown, setting: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 60 || value > 2_147_483) {
    throw new Error(`${setting} 必须是 60 到 2147483 之间的整数`);
  }
  return value;
}

export function projectChannels(env: NodeJS.ProcessEnv, channelRepos?: unknown) {
  const channels = new Map<string, ProjectChannel>();
  const defaultPollIntervalSeconds = parseIntervalSeconds(Number(env.POLL_INTERVAL_SECONDS || "300"), "POLL_INTERVAL_SECONDS");
  const statePath = env.STATE_PATH || "github-discord.sqlite3";
  const stateFile = parse(statePath);
  const legacyChannel = env.DISCORD_CHANNEL_ID?.trim();
  const legacyRepos = env.GITHUB_REPOS?.trim();
  const inlineSubscriptions = env.DISCORD_CHANNEL_REPOS?.trim() || undefined;
  const subscriptionsFile = env.DISCORD_CHANNEL_REPOS_FILE?.trim();
  if (inlineSubscriptions && subscriptionsFile) {
    throw new Error("DISCORD_CHANNEL_REPOS 和 DISCORD_CHANNEL_REPOS_FILE 只能设置一个");
  }
  const setting = subscriptionsFile ? "DISCORD_CHANNEL_REPOS_FILE" : "DISCORD_CHANNEL_REPOS";
  let subscriptions = inlineSubscriptions;
  if (subscriptionsFile) {
    try {
      subscriptions = readFileSync(subscriptionsFile, "utf8");
    } catch (error) {
      throw new Error("无法读取 DISCORD_CHANNEL_REPOS_FILE 指定的文件", { cause: error });
    }
  }

  function addChannel(id: string, subscription: unknown, feedStatePath: string, setting: string) {
    if (!/^\d{17,20}$/.test(id)) throw new Error(`${setting} 必须使用 Discord 频道 ID`);
    if (channels.has(id)) throw new Error(`频道 ${id} 重复配置了仓库订阅`);
    let values = subscription;
    let announcementTypes: ProjectChannel["announcementTypes"];
    let announcementIntervals: Map<ProjectEvent["type"], number | null> | undefined;
    let pollIntervalSeconds = defaultPollIntervalSeconds;
    if (subscription && typeof subscription === "object" && !Array.isArray(subscription)) {
      if (Object.keys(subscription).some((key) => key !== "repos" && key !== "events" && key !== "pollIntervalSeconds")) {
        throw new Error(`${setting} 中频道 ${id} 的订阅对象只支持 repos、events 和 pollIntervalSeconds`);
      }
      values = "repos" in subscription ? subscription.repos : undefined;
      if ("pollIntervalSeconds" in subscription) {
        pollIntervalSeconds = parseIntervalSeconds(subscription.pollIntervalSeconds, `${setting} 中频道 ${id} 的 pollIntervalSeconds`);
      }
      if ("events" in subscription) {
        const events = subscription.events;
        const field = `${setting} 中频道 ${id} 的 events`;
        if (Array.isArray(events)) {
          if (!events.every((name): name is keyof typeof announcementEventTypes =>
            typeof name === "string" && Object.hasOwn(announcementEventTypes, name))) {
            throw new Error(`${field} 必须是数组，支持 ${Object.keys(announcementEventTypes).join(", ")}`);
          }
          const types = [...new Set(events.map((name) => announcementEventTypes[name]))];
          if (types.length !== defaultAnnouncementTypes.length || defaultAnnouncementTypes.some((type) => !types.includes(type))) {
            announcementTypes = types;
          }
        } else if (events && typeof events === "object") {
          announcementIntervals = new Map();
          for (const [name, interval] of Object.entries(events)) {
            if (!Object.hasOwn(announcementEventTypes, name)) {
              throw new Error(`${field} 不支持事件类型 ${JSON.stringify(name)}，支持 ${Object.keys(announcementEventTypes).join(", ")}`);
            }
            const type = announcementEventTypes[name as keyof typeof announcementEventTypes];
            announcementIntervals.set(type, interval === null ? null : parseIntervalSeconds(interval, `${field}.${name}`));
          }
        } else {
          throw new Error(`${field} 必须是数组或对象`);
        }
      }
    }
    if (!Array.isArray(values) || !values.every((repo) => typeof repo === "string")) {
      throw new Error(`${setting} 中频道 ${id} 的仓库必须是字符串数组`);
    }
    const repos = [...new Set(values.map((repo) => repo.trim().toLowerCase()))];
    if (!repos.length || !repos.every((repo) => /^[a-z0-9-]+\/[a-z0-9_.-]+$/.test(repo) && !/\/\.{1,2}$/.test(repo))) {
      throw new Error(`${setting} 必须为每个频道配置至少一个有效的 owner/repo`);
    }
    const askScope = createHash("sha256").update(JSON.stringify([...repos].sort())).digest("hex");
    channels.set(id, { repos, announcementTypes, announcementIntervals, pollIntervalSeconds, feedStatePath, askScope });
  }

  if (channelRepos === undefined && !subscriptionsFile && (legacyChannel || legacyRepos || !subscriptions)) {
    if (!legacyChannel || !legacyRepos) throw new Error("请同时设置 DISCORD_CHANNEL_ID 和 GITHUB_REPOS");
    addChannel(legacyChannel, legacyRepos.split(","), statePath, "DISCORD_CHANNEL_ID / GITHUB_REPOS");
  }

  if (subscriptions !== undefined) {
    try {
      channelRepos = JSON.parse(subscriptions);
    } catch {
      throw new Error(`${setting} 必须提供以频道 ID 为键的 JSON 对象`);
    }
  }
  if (channelRepos !== undefined) {
    if (!channelRepos || typeof channelRepos !== "object" || Array.isArray(channelRepos) || Object.keys(channelRepos).length === 0) {
      throw new Error(`${setting} 必须提供以频道 ID 为键的非空 JSON 对象`);
    }
    for (const [id, subscription] of Object.entries(channelRepos)) {
      const channelStatePath = id === legacyChannel || statePath === ":memory:" ? statePath
        : join(stateFile.dir, `${stateFile.name}.${id}${stateFile.ext || ".sqlite3"}`);
      addChannel(id, subscription, channelStatePath, setting);
    }
  }
  if (legacyChannel && !channels.has(legacyChannel)) {
    throw new Error(`${setting} 必须包含 DISCORD_CHANNEL_ID 指定的原频道，才能沿用 STATE_PATH`);
  }

  return channels;
}
