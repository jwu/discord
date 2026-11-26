import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, parse } from "node:path";

export type ProjectChannel = {
  repos: readonly string[];
  feedStatePath: string;
  askScope: string;
};

export function projectChannels(env: NodeJS.ProcessEnv, channelRepos?: unknown) {
  const channels = new Map<string, ProjectChannel>();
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

  function addChannel(id: string, values: string[], feedStatePath: string, setting: string) {
    if (!/^\d{17,20}$/.test(id)) throw new Error(`${setting} 必须使用 Discord 频道 ID`);
    if (channels.has(id)) throw new Error(`频道 ${id} 重复配置了仓库订阅`);
    const repos = [...new Set(values.map((repo) => repo.trim().toLowerCase()))];
    if (!repos.length || !repos.every((repo) => /^[a-z0-9-]+\/[a-z0-9_.-]+$/.test(repo) && !/\/\.{1,2}$/.test(repo))) {
      throw new Error(`${setting} 必须为每个频道配置至少一个有效的 owner/repo`);
    }
    const askScope = createHash("sha256").update(JSON.stringify([...repos].sort())).digest("hex");
    channels.set(id, { repos, feedStatePath, askScope });
  }

  if (channelRepos === undefined && !subscriptionsFile && (legacyChannel || legacyRepos || !subscriptions)) {
    if (!legacyChannel || !legacyRepos) throw new Error("请同时设置 DISCORD_CHANNEL_ID 和 GITHUB_REPOS");
    addChannel(legacyChannel, legacyRepos.split(","), statePath, "DISCORD_CHANNEL_ID / GITHUB_REPOS");
  }

  if (subscriptions !== undefined) {
    try {
      channelRepos = JSON.parse(subscriptions);
    } catch {
      throw new Error(`${setting} 必须提供 JSON 对象，键为频道 ID，值为仓库数组`);
    }
  }
  if (channelRepos !== undefined) {
    if (!channelRepos || typeof channelRepos !== "object" || Array.isArray(channelRepos) || Object.keys(channelRepos).length === 0) {
      throw new Error(`${setting} 必须提供非空 JSON 对象，键为频道 ID，值为仓库数组`);
    }
    for (const [id, repos] of Object.entries(channelRepos)) {
      if (!Array.isArray(repos) || !repos.every((repo) => typeof repo === "string")) {
        throw new Error(`${setting} 中频道 ${id} 的仓库必须是字符串数组`);
      }
      const channelStatePath = id === legacyChannel || statePath === ":memory:" ? statePath
        : join(stateFile.dir, `${stateFile.name}.${id}${stateFile.ext || ".sqlite3"}`);
      addChannel(id, repos, channelStatePath, setting);
    }
  }
  if (legacyChannel && !channels.has(legacyChannel)) {
    throw new Error(`${setting} 必须包含 DISCORD_CHANNEL_ID 指定的原频道，才能沿用 STATE_PATH`);
  }

  return channels;
}
