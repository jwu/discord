import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { ProjectEvent, ProjectSnapshot, SummarizeRequest } from "./project_agent.ts";
import { defaultAnnouncementTypes } from "./project_channels.ts";

type PendingAnnouncement = { id: string; repo: string; events: string; content: string | null; attempt: number };

type FeedOptions = {
  statePath: string;
  channelId: string;
  repos: readonly string[];
  announcementTypes?: readonly ProjectEvent["type"][];
  maxEventAgeMinutes?: number;
  summarize: (request: SummarizeRequest) => Promise<string | null>;
  publish: (message: { content: string; nonce: string }) => Promise<unknown>;
  onError: (repo: string, reason: string) => void;
};

const batchSize = 8;

function shouldAnnounce(event: ProjectEvent) {
  switch (event.type) {
    case "PushEvent":
      return true;
    case "PullRequestEvent":
    case "IssuesEvent":
      return event.action !== undefined && ["opened", "reopened", "closed"].includes(event.action);
    case "ReleaseEvent":
      return event.action !== undefined && ["published", "released", "prereleased"].includes(event.action);
    case "IssueCommentEvent":
    case "PullRequestReviewCommentEvent":
    case "CommitCommentEvent":
      return event.action === "created";
    default:
      return false;
  }
}

export function openProjectFeed({ statePath, channelId, repos, announcementTypes, maxEventAgeMinutes = 60, summarize, publish, onError }: FeedOptions) {
  const subscribedRepos = new Set(repos);
  const includedTypes = new Set(announcementTypes ?? defaultAnnouncementTypes);
  const db = new DatabaseSync(statePath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS repositories (name TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS pending_announcements (
      id TEXT PRIMARY KEY,
      channel_id TEXT NOT NULL,
      repo TEXT NOT NULL,
      events TEXT NOT NULL,
      content TEXT,
      attempt INTEGER NOT NULL DEFAULT 0
    );
  `);
  const knownRepo = db.prepare("SELECT 1 FROM repositories WHERE name = ?");
  const addRepo = db.prepare("INSERT INTO repositories VALUES (?)");
  const recordEvent = db.prepare("INSERT OR IGNORE INTO seen VALUES (?)");
  const enqueue = db.prepare("INSERT INTO pending_announcements (id, channel_id, repo, events) VALUES (?, ?, ?, ?)");
  const listPending = db.prepare("SELECT id, repo, events, content, attempt FROM pending_announcements WHERE channel_id = ? ORDER BY rowid");
  const saveContent = db.prepare("UPDATE pending_announcements SET content = ? WHERE id = ?");
  const narrowPending = db.prepare("UPDATE pending_announcements SET id = ?, events = ?, content = NULL, attempt = 0 WHERE id = ?");
  const incrementAttempt = db.prepare("UPDATE pending_announcements SET attempt = attempt + 1 WHERE id = ?");
  const delivered = db.prepare("DELETE FROM pending_announcements WHERE id = ?");

  function acceptsEvent(event: ProjectEvent, oldestEventAt: number) {
    return Date.parse(event.at ?? "") >= oldestEventAt
      && includedTypes.has(event.type)
      && shouldAnnounce(event);
  }

  function announcementId(repo: string, events: ProjectEvent[]) {
    const identity = [channelId, repo, ...events.map((event) => event.id)];
    return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  }

  function ingest(repo: string, events: ProjectEvent[], oldestEventAt: number) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const initialized = Boolean(knownRepo.get(repo));
      if (!initialized) addRepo.run(repo);
      const fresh: ProjectEvent[] = [];
      for (const event of [...events].reverse()) {
        const { changes } = recordEvent.run(event.id);
        if (initialized && changes && acceptsEvent(event, oldestEventAt)) fresh.push(event);
      }
      for (let offset = 0; offset < fresh.length; offset += batchSize) {
        const batch = fresh.slice(offset, offset + batchSize);
        enqueue.run(announcementId(repo, batch), channelId, repo, JSON.stringify(batch));
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  return {
    async tick(snapshot: ProjectSnapshot, signal: AbortSignal) {
      signal.throwIfAborted();
      const oldestEventAt = Date.parse(snapshot.fetchedAt) - maxEventAgeMinutes * 60_000;
      if (!Number.isFinite(oldestEventAt)) throw new Error("GitHub 快照时间无效");
      for (const activity of snapshot.repositories) {
        if (!subscribedRepos.has(activity.repo)) continue;
        if ("unavailable" in activity) onError(activity.repo, activity.unavailable);
        else ingest(activity.repo, activity.events, oldestEventAt);
      }
      const blockedRepos = new Set<string>();
      const pending = listPending.all(channelId) as PendingAnnouncement[];
      for (const row of pending) {
        signal.throwIfAborted();
        if (!subscribedRepos.has(row.repo) || blockedRepos.has(row.repo)) continue;
        try {
          let { id, content, attempt } = row;
          const queuedEvents = JSON.parse(row.events) as ProjectEvent[];
          const events = queuedEvents.filter((event) => acceptsEvent(event, oldestEventAt));
          if (!events.length) {
            delivered.run(id);
            continue;
          }
          if (events.length !== queuedEvents.length) {
            const filteredId = announcementId(row.repo, events);
            narrowPending.run(filteredId, JSON.stringify(events), id);
            id = filteredId;
            content = null;
            attempt = 0;
          }
          if (!content) {
            content = await summarize({
              repo: row.repo,
              events,
              announcementTypes,
              requestId: `announcement:${id}:${attempt}`,
              signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
            });
            if (!content) {
              incrementAttempt.run(id);
              throw new Error("Agent 未返回摘要");
            }
            saveContent.run(content, id);
          }
          signal.throwIfAborted();
          await publish({ content, nonce: id.slice(0, 24) });
          delivered.run(id);
        } catch (error) {
          if (signal.aborted) throw error;
          blockedRepos.add(row.repo);
          onError(row.repo, error instanceof Error ? error.name : "Unknown error");
        }
      }
    },
    close: () => db.close(),
  };
}
