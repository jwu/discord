import type { ProjectSnapshot } from "./project_agent.ts";
import type { openProjectFeed } from "./project_feed.ts";

export type ScheduledProjectChannel = {
  feed: ReturnType<typeof openProjectFeed>;
  repos: readonly string[];
  pollIntervalSeconds: number;
  nextAt: number;
};

type PollOptions = {
  signal: AbortSignal;
  fetchActivity: (repos: readonly string[], signal: AbortSignal) => Promise<ProjectSnapshot>;
  onFetchError: (error: unknown) => void;
  onTickError: (error: unknown) => void;
  now?: () => number;
};

export function planProjectPoll<T extends { repos: readonly string[]; nextAt: number }>(channels: readonly T[], now: number) {
  const due = channels.filter(({ nextAt }) => nextAt <= now);
  const repos = [...new Set(due.flatMap((channel) => channel.repos))];
  const nextAt = channels.reduce((earliest, channel) => Math.min(earliest, channel.nextAt), Infinity);
  return { due, repos, delayMs: Math.max(0, nextAt - now) };
}

export function nextProjectPollAt(completedAt: number, pollIntervalSeconds: number) {
  return completedAt + pollIntervalSeconds * 1000;
}

export async function pollProjectChannels(
  channels: readonly ScheduledProjectChannel[],
  { signal, fetchActivity, onFetchError, onTickError, now = () => performance.now() }: PollOptions,
) {
  const { due, repos, delayMs } = planProjectPoll(channels, now());
  if (delayMs > 0) return delayMs;
  const snapshot = await fetchActivity(repos, signal).catch((error: unknown) => {
    signal.throwIfAborted();
    onFetchError(error);
  });
  signal.throwIfAborted();
  const fetchCompletedAt = now();
  for (const channel of due) {
    if (snapshot) {
      await channel.feed.tick(snapshot, signal).catch((error: unknown) => {
        signal.throwIfAborted();
        onTickError(error);
      });
    }
    channel.nextAt = nextProjectPollAt(snapshot ? now() : fetchCompletedAt, channel.pollIntervalSeconds);
  }
  return 0;
}
