export const BOT_READY_MARKER = "discord-project-bot ready";

export function logReady(failedChannelIds: readonly string[] = []) {
  if (failedChannelIds.length) console.warn(`以下频道的播报状态尚未打开，将继续重试：${failedChannelIds.join(", ")}`);
  console.log(BOT_READY_MARKER);
}
