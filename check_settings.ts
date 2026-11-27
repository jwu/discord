import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { configureBotModels } from "./bot_models.ts";
import { readBotSettings } from "./bot_settings.ts";
import { messageStatePath } from "./discord_mention.ts";
import { projectChannels } from "./project_channels.ts";

function statePathIsValid(path: string) {
  return path.startsWith("/state/") && posix.resolve(path).startsWith("/state/") &&
    !path.split("/").includes("..") && !path.includes("\0") && !path.endsWith("/");
}

export async function checkSettings(path: string) {
  const { env, channelRepos } = (() => {
    try {
      return readBotSettings(path);
    } catch {
      throw new Error("无法解析配置文件，请检查 JSON 格式及字段类型");
    }
  })();
  if (!env.DISCORD_BOT_TOKEN?.trim()) throw new Error("请设置 DISCORD_BOT_TOKEN");
  if (!/^\d{17,20}$/.test(env.DISCORD_GUILD_ID?.trim() ?? "")) throw new Error("DISCORD_GUILD_ID 必须是 Discord ID");
  const channels = (() => {
    try {
      return projectChannels(env, channelRepos);
    } catch {
      throw new Error("DISCORD_CHANNEL_REPOS 订阅配置无效");
    }
  })();
  const sharedFeedPath = env.STATE_PATH ?? "";
  if (!statePathIsValid(sharedFeedPath) || [...channels.values()].some(({ feedStatePath }) => !statePathIsValid(feedStatePath))) {
    throw new Error("STATE_PATH 和频道播报路径必须是 /state/ 下的绝对文件路径");
  }
  const askStatePath = env.DISCORD_ASK_STATE_PATH ?? "";
  if (!statePathIsValid(askStatePath) || !statePathIsValid(messageStatePath(askStatePath))) {
    throw new Error("DISCORD_ASK_STATE_PATH 及其派生的问答库路径必须是 /state/ 下的绝对文件路径");
  }
  const interval = Number(env.POLL_INTERVAL_SECONDS || "300");
  if (!Number.isInteger(interval) || interval < 60 || interval > 2_147_483) {
    throw new Error("POLL_INTERVAL_SECONDS 必须是 60 到 2147483 之间的整数");
  }
  const maxAge = Number(env.ANNOUNCEMENT_MAX_AGE_MINUTES ?? "1");
  if (!Number.isSafeInteger(maxAge) || maxAge < 1) throw new Error("ANNOUNCEMENT_MAX_AGE_MINUTES 必须是正整数");

  const provider = env.DISCORD_MODEL_PROVIDER?.trim() || "openai";
  if (provider === "openai") {
    try {
      await configureBotModels(env);
    } catch {
      throw new Error("请检查 OpenAI 凭据和模型配置");
    }
  } else if (provider === "magpie") {
    const endpoint = URL.parse(env.MAGPIE_BASE_URL?.trim() || "http://127.0.0.1:3425/v1");
    if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
      throw new Error("MAGPIE_BASE_URL 必须是有效的 HTTP(S) API 地址");
    }
  } else {
    throw new Error("DISCORD_MODEL_PROVIDER 必须是 openai 或 magpie");
  }
  return { sharedFeedPath, channels };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (!process.argv[2]) throw new Error("请提供配置文件路径");
    await checkSettings(process.argv[2]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "配置校验失败");
    process.exitCode = 1;
  }
}
