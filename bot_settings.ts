import { readFileSync } from "node:fs";

const defaultFeedbackRepository = "jwu/discord";
const stringSettings = new Set([
  "DISCORD_BOT_TOKEN", "DISCORD_GUILD_ID", "GITHUB_TOKEN", "GITHUB_FEEDBACK_REPO", "GITHUB_FEEDBACK_TOKEN",
  "DISCORD_MODEL_PROVIDER", "DISCORD_ASK_MODEL", "DISCORD_ANNOUNCE_MODEL", "DISCORD_DIGEST_MODEL",
  "OPENAI_API_KEY", "MAGPIE_BASE_URL", "MAGPIE_API_KEY",
  "STATE_PATH", "DISCORD_ASK_STATE_PATH",
]);

export function readFeedbackSettings(env: NodeJS.ProcessEnv) {
  if (env.GITHUB_FEEDBACK_REPO === undefined && env.GITHUB_FEEDBACK_TOKEN === undefined) return;
  const repo = env.GITHUB_FEEDBACK_REPO?.trim().toLowerCase() ?? defaultFeedbackRepository;
  if (!/^[a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100}$/.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error("GITHUB_FEEDBACK_REPO 必须是有效的 owner/repo");
  }
  const token = env.GITHUB_FEEDBACK_TOKEN?.trim();
  if (!token || !/^[a-z0-9_-]+$/i.test(token) || token === env.GITHUB_TOKEN?.trim()) {
    throw new Error("GITHUB_FEEDBACK_TOKEN 必须是独立的 GitHub Issues 写入凭据");
  }
  return { repo, token };
}

export function readBotSettings(path: string | undefined) {
  if (path === undefined) return { env: process.env, channelRepos: undefined, askChannels: undefined };

  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error("无法读取指定的 settings.json", { cause: error });
  }
  let settings: unknown;
  try {
    settings = JSON.parse(content);
  } catch {
    throw new Error("settings.json 必须是有效的 JSON");
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
    throw new Error("settings.json 必须是 JSON 对象");
  }

  const env: NodeJS.ProcessEnv = {};
  let channelRepos: unknown;
  let askChannels: unknown;
  for (const [key, value] of Object.entries(settings)) {
    if (key === "DISCORD_CHANNEL_REPOS") {
      channelRepos = value;
      continue;
    }
    if (key === "DISCORD_ASK_CHANNELS") {
      askChannels = value;
      continue;
    }
    if (stringSettings.has(key)) {
      if (typeof value !== "string") throw new Error(`settings.json 中的 ${key} 必须是字符串`);
      env[key] = value;
    } else if (key === "POLL_INTERVAL_SECONDS" || key === "ANNOUNCEMENT_MAX_AGE_MINUTES") {
      if (!Number.isSafeInteger(value)) throw new Error(`settings.json 中的 ${key} 必须是整数`);
      env[key] = String(value);
    } else if (key === "MAGPIE_ALLOW_UNLISTED_MODEL") {
      if (typeof value !== "boolean") throw new Error("settings.json 中的 MAGPIE_ALLOW_UNLISTED_MODEL 必须是布尔值");
      env[key] = String(value);
    } else {
      throw new Error("settings.json 包含未知的配置字段");
    }
  }
  return { env, channelRepos, askChannels };
}
