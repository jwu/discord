import { setTimeout as sleep } from "node:timers/promises";
import type { ProjectSnapshot } from "./project_agent.ts";
import type { openProjectFeed } from "./project_feed.ts";

type ProjectFeed = Pick<ReturnType<typeof openProjectFeed>, "tick" | "close"> & {
  hasUnconfirmedSends?: () => boolean;
  hasUnsettledGenerations?: () => boolean;
};

type ProjectPollChannel = {
  channelId: string;
  openFeed: () => ProjectFeed;
  repos: readonly string[];
  pollIntervalSeconds: number;
};

type ScheduledProjectChannel = ProjectPollChannel & { feed?: ProjectFeed; nextAt: number };

const pendingRetryIntervalSeconds = 60;

type PollOptions = {
  signal: AbortSignal;
  fetchActivity: (repos: readonly string[], signal: AbortSignal) => Promise<ProjectSnapshot>;
  onOpenError: (channelId: string, error: unknown) => void;
  onFetchError: (error: unknown) => void;
  onTickError: (error: unknown) => void;
  now?: () => number;
};

export function planProjectPoll<T extends { nextAt: number }>(channels: readonly T[], now: number) {
  const due = channels.filter(({ nextAt }) => nextAt <= now);
  const nextAt = channels.reduce((earliest, channel) => Math.min(earliest, channel.nextAt), Infinity);
  return { due, delayMs: Math.max(0, nextAt - now) };
}

export function nextProjectPollAt(completedAt: number, pollIntervalSeconds: number) {
  return completedAt + pollIntervalSeconds * 1000;
}

export async function pollProjectChannels(
  channels: readonly ScheduledProjectChannel[],
  { signal, fetchActivity, onOpenError, onFetchError, onTickError, now = () => performance.now() }: PollOptions,
  onFeedsOpened?: () => void,
) {
  const { due, delayMs } = planProjectPoll(channels, now());
  if (delayMs > 0) return delayMs;
  const ready: { channel: ScheduledProjectChannel; feed: ProjectFeed }[] = [];
  for (const channel of due) {
    signal.throwIfAborted();
    try {
      const feed = channel.feed ??= channel.openFeed();
      ready.push({ channel, feed });
    } catch (error) {
      channel.nextAt = nextProjectPollAt(now(), channel.pollIntervalSeconds);
      onOpenError(channel.channelId, error);
    }
  }
  if (!ready.length) return 0;
  signal.throwIfAborted();
  onFeedsOpened?.();
  const repos = [...new Set(ready.flatMap(({ channel }) => channel.repos))];
  const snapshot = await fetchActivity(repos, signal).catch((error: unknown) => {
    signal.throwIfAborted();
    onFetchError(error);
  });
  signal.throwIfAborted();
  const fetchCompletedAt = now();
  for (const { channel, feed } of ready) {
    try {
      if (snapshot) await feed.tick(snapshot, signal);
    } catch (error) {
      signal.throwIfAborted();
      onTickError(error);
    }
    signal.throwIfAborted();
    let hasPendingWork = true;
    try {
      hasPendingWork = (feed.hasUnconfirmedSends?.() ?? false) || (feed.hasUnsettledGenerations?.() ?? false);
    } catch (error) {
      signal.throwIfAborted();
      onTickError(error);
    }
    const interval = hasPendingWork ? Math.min(channel.pollIntervalSeconds, pendingRetryIntervalSeconds) : channel.pollIntervalSeconds;
    channel.nextAt = nextProjectPollAt(snapshot ? now() : fetchCompletedAt, interval);
  }
  return 0;
}

export async function runProjectPoll(
  channels: readonly ProjectPollChannel[],
  { wait = (delayMs, signal) => sleep(delayMs, undefined, { signal }), beforeClose, onReady, ...options }: PollOptions & {
    wait?: (delayMs: number, signal: AbortSignal) => Promise<void>;
    beforeClose?: () => Promise<unknown> | undefined;
    onReady?: (failedChannelIds: readonly string[]) => void;
  },
) {
  const scheduled: ScheduledProjectChannel[] = channels.map((channel) => ({ ...channel, nextAt: 0 }));
  const { signal } = options;
  function notifyReady() {
    const failedChannelIds = scheduled.filter(({ feed }) => !feed).map(({ channelId }) => channelId);
    onReady?.(failedChannelIds);
    onReady = undefined;
  }
  try {
    while (scheduled.length && !signal.aborted) {
      const delayMs = await pollProjectChannels(scheduled, options, onReady && notifyReady);
      if (delayMs > 0) await wait(Math.ceil(delayMs), signal);
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    try {
      await beforeClose?.();
    } finally {
      for (const { feed } of scheduled) feed?.close();
    }
  }
}
