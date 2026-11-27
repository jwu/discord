import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { DatabaseSync } from "node:sqlite";
import type { DigestEvent, ProjectEvent, ProjectSnapshot, SummarizeDigestRequest, SummarizeRequest } from "./project_agent.ts";
import { defaultAnnouncementTypes } from "./project_channels.ts";

type PendingAnnouncement = { id: string; repo: string; events: string; content: string | null; attempt: number; nonce: string | null };
type DigestWindow = { id: number; event_type: ProjectEvent["type"] };
type PendingDigest = DigestWindow & { content: string | null; attempt: number; nonce: string | null };
type StoredDigestEvent = { repo: string; event: string };
type Delivery = {
  key: string;
  source: string;
  markAttempt: () => boolean;
  confirm: () => void;
  clearAttempt: () => void;
};
type AnnouncementSettlement = { delivery: Delivery; rejectedAttempt?: symbol };

type FeedOptions = {
  statePath: string;
  channelId: string;
  repos: readonly string[];
  announcementTypes?: readonly ProjectEvent["type"][];
  announcementIntervals?: ReadonlyMap<ProjectEvent["type"], number | null>;
  maxEventAgeMinutes?: number;
  now?: () => number;
  summarize: (request: SummarizeRequest) => Promise<string | null>;
  summarizeDigest?: (request: SummarizeDigestRequest) => Promise<string | null>;
  publish: (message: { content: string; nonce: string }, signal: AbortSignal) => Promise<unknown>;
  publishTimeoutMs?: number;
  onError: (source: string, reason: string) => void;
};

const batchSize = 8;

export class AnnouncementRejected extends Error {
  constructor(cause: Error) {
    super(cause.message, { cause });
    this.name = cause.name;
  }
}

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

function digestId(channelId: string, eventType: ProjectEvent["type"], ids: readonly string[]) {
  return createHash("sha256").update(JSON.stringify([channelId, "digest", eventType, ...ids])).digest("hex");
}

export function openProjectFeed(options: FeedOptions) {
  const db = new DatabaseSync(options.statePath);
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS repositories (name TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS pending_announcements (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        events TEXT NOT NULL,
        content TEXT,
        attempt INTEGER NOT NULL DEFAULT 0,
        sending INTEGER NOT NULL DEFAULT 0,
        nonce TEXT
      );
      CREATE TABLE IF NOT EXISTS digest_windows (
        id INTEGER PRIMARY KEY,
        channel_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        sealed INTEGER NOT NULL DEFAULT 0,
        content TEXT,
        attempt INTEGER NOT NULL DEFAULT 0,
        nonce TEXT
      );
      CREATE INDEX IF NOT EXISTS digest_windows_by_channel ON digest_windows (channel_id, sealed, due_at);
      CREATE UNIQUE INDEX IF NOT EXISTS open_digest_window ON digest_windows (channel_id, event_type) WHERE sealed = 0;
      CREATE TABLE IF NOT EXISTS digest_events (
        window_id INTEGER NOT NULL REFERENCES digest_windows(id) ON DELETE CASCADE,
        repo TEXT NOT NULL,
        event TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS digest_events_by_window ON digest_events (window_id);
    `);
    const pendingColumns = db.prepare("PRAGMA table_info(pending_announcements)").all();
    if (!pendingColumns.some(({ name }) => name === "sending")) {
      // A saved legacy summary may already have been sent.
      db.exec(`
        ALTER TABLE pending_announcements ADD COLUMN sending INTEGER NOT NULL DEFAULT 0;
        UPDATE pending_announcements SET sending = 1 WHERE content IS NOT NULL;
      `);
    }
    if (!pendingColumns.some(({ name }) => name === "nonce")) {
      db.exec("ALTER TABLE pending_announcements ADD COLUMN nonce TEXT");
    }
    db.exec(`
      UPDATE pending_announcements SET nonce = substr(id, 1, 24) WHERE sending = 1 AND nonce IS NULL;
      UPDATE pending_announcements SET nonce = NULL WHERE sending = 0 AND nonce IS NOT NULL;
    `);
    if (!db.prepare("PRAGMA table_info(digest_windows)").all().some(({ name }) => name === "nonce")) {
      db.exec("ALTER TABLE digest_windows ADD COLUMN nonce TEXT");
      const windows = db.prepare("SELECT id, channel_id, event_type FROM digest_windows WHERE content IS NOT NULL");
      const events = db.prepare("SELECT json_extract(event, '$.id') AS id FROM digest_events WHERE window_id = ? ORDER BY rowid");
      const saveNonce = db.prepare("UPDATE digest_windows SET nonce = ? WHERE id = ?");
      for (const row of windows.all() as (DigestWindow & { channel_id: string })[]) {
        const ids = (events.all(row.id) as { id: string }[]).map(({ id }) => id);
        saveNonce.run(digestId(row.channel_id, row.event_type, ids).slice(0, 24), row.id);
      }
    }
    db.exec("COMMIT");
    return createProjectFeed(db, options);
  } catch (error) {
    db.close();
    throw error;
  }
}

function createProjectFeed(db: DatabaseSync, {
  channelId, repos, announcementTypes, announcementIntervals, maxEventAgeMinutes = 60, now = Date.now,
  summarize, summarizeDigest, publish, publishTimeoutMs = 30_000, onError,
}: FeedOptions) {
  const subscribedRepos = new Set(repos);
  const includedTypes = new Set(announcementIntervals?.keys() ?? announcementTypes ?? defaultAnnouncementTypes);
  const immediateTypes = announcementIntervals
    ? [...announcementIntervals].filter(([, interval]) => interval === null).map(([type]) => type)
    : announcementTypes;
  const knownRepo = db.prepare("SELECT 1 FROM repositories WHERE name = ?");
  const addRepo = db.prepare("INSERT INTO repositories VALUES (?)");
  const recordEvent = db.prepare("INSERT OR IGNORE INTO seen VALUES (?)");
  const enqueue = db.prepare("INSERT INTO pending_announcements (id, channel_id, repo, events) VALUES (?, ?, ?, ?)");
  const listPending = db.prepare("SELECT id FROM pending_announcements WHERE channel_id = ? ORDER BY rowid");
  const getPending = db.prepare("SELECT id, repo, events, content, attempt, nonce FROM pending_announcements WHERE id = ?");
  const discardPendingRepos = db.prepare(`
    DELETE FROM pending_announcements
    WHERE channel_id = ? AND sending = 0 AND repo NOT IN (SELECT value FROM json_each(?))
  `);
  const saveContent = db.prepare("UPDATE pending_announcements SET content = ? WHERE id = ?");
  const markPendingSending = db.prepare("UPDATE pending_announcements SET sending = 1, nonce = ? WHERE id = ? AND nonce IS ?");
  const clearPendingSending = db.prepare("UPDATE pending_announcements SET sending = 0, nonce = NULL WHERE id = ? AND nonce = ?");
  const narrowPending = db.prepare("UPDATE pending_announcements SET id = ?, events = ?, content = NULL, attempt = 0 WHERE id = ?");
  const incrementAttempt = db.prepare("UPDATE pending_announcements SET attempt = attempt + 1 WHERE id = ?");
  const delivered = db.prepare("DELETE FROM pending_announcements WHERE id = ?");
  const openWindow = db.prepare("INSERT OR IGNORE INTO digest_windows (channel_id, event_type, due_at) VALUES (?, ?, ?)");
  const findWindow = db.prepare("SELECT id FROM digest_windows WHERE channel_id = ? AND event_type = ? AND sealed = 0");
  const enqueueDigest = db.prepare("INSERT INTO digest_events (window_id, repo, event) VALUES (?, ?, ?)");
  const dueWindow = db.prepare("SELECT 1 FROM digest_windows WHERE channel_id = ? AND sealed = 0 AND due_at <= ? LIMIT 1");
  const sealWindows = db.prepare("UPDATE digest_windows SET sealed = 1 WHERE channel_id = ? AND sealed = 0 AND due_at <= ?");
  const listWindows = db.prepare("SELECT id, event_type FROM digest_windows WHERE channel_id = ? AND nonce IS NULL");
  const readyWindows = db.prepare("SELECT id FROM digest_windows WHERE channel_id = ? AND sealed = 1 ORDER BY id");
  const getWindow = db.prepare("SELECT id, event_type, content, attempt, nonce FROM digest_windows WHERE id = ?");
  const windowRepos = db.prepare("SELECT DISTINCT repo FROM digest_events WHERE window_id = ?");
  const windowEvents = db.prepare("SELECT repo, event FROM digest_events WHERE window_id = ? ORDER BY rowid");
  const removeDigestRepo = db.prepare("DELETE FROM digest_events WHERE window_id = ? AND repo = ?");
  const saveDigest = db.prepare("UPDATE digest_windows SET content = ? WHERE id = ?");
  const markDigestSending = db.prepare("UPDATE digest_windows SET nonce = ? WHERE id = ? AND nonce IS ?");
  const clearDigestSending = db.prepare("UPDATE digest_windows SET nonce = NULL WHERE id = ? AND nonce = ?");
  const confirmDigest = db.prepare("DELETE FROM digest_windows WHERE id = ? AND nonce = ?");
  const retryDigest = db.prepare("UPDATE digest_windows SET attempt = attempt + 1 WHERE id = ?");
  const resetDigest = db.prepare("UPDATE digest_windows SET content = NULL, attempt = 0 WHERE id = ?");
  const discardDigest = db.prepare("DELETE FROM digest_windows WHERE id = ?");
  const unconfirmed = db.prepare(`
    SELECT 1 FROM pending_announcements WHERE channel_id = ? AND sending = 1
    UNION ALL
    SELECT 1 FROM digest_windows WHERE channel_id = ? AND nonce IS NOT NULL
    LIMIT 1
  `);
  const latestSends = new Map<string, symbol>();
  const pendingSettlements = new Map<string, AnnouncementSettlement>();
  let closed = false;

  function acceptsEvent(event: ProjectEvent, oldestEventAt: number) {
    return Date.parse(event.at ?? "") >= oldestEventAt
      && includedTypes.has(event.type)
      && shouldAnnounce(event);
  }

  function announcementId(repo: string, events: ProjectEvent[]) {
    const identity = [channelId, repo, ...events.map((event) => event.id)];
    return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  }

  function transaction(work: () => void) {
    db.exec("BEGIN IMMEDIATE");
    try {
      work();
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  // A paused channel keeps its unsent windows until it has an active subscription again.
  if (includedTypes.size) {
    transaction(() => {
      discardPendingRepos.run(channelId, JSON.stringify(repos));
      for (const { id, event_type: eventType } of listWindows.all(channelId) as DigestWindow[]) {
        if (!includedTypes.has(eventType)) {
          discardDigest.run(id);
          continue;
        }
        const queuedRepos = windowRepos.all(id) as { repo: string }[];
        const removedRepos = queuedRepos.filter(({ repo }) => !subscribedRepos.has(repo));
        if (removedRepos.length === queuedRepos.length) {
          discardDigest.run(id);
        } else if (removedRepos.length) {
          for (const { repo } of removedRepos) removeDigestRepo.run(id, repo);
          resetDigest.run(id);
        }
      }
    });
  }

  function ingest(repo: string, events: ProjectEvent[], oldestEventAt: number) {
    transaction(() => {
      const initialized = Boolean(knownRepo.get(repo));
      if (!initialized) addRepo.run(repo);
      const fresh: ProjectEvent[] = [];
      const windows = new Map<ProjectEvent["type"], number>();
      for (const event of [...events].reverse()) {
        const { changes } = recordEvent.run(event.id);
        if (!initialized || !changes || !acceptsEvent(event, oldestEventAt)) continue;
        const interval = announcementIntervals?.get(event.type);
        if (typeof interval !== "number") {
          fresh.push(event);
          continue;
        }
        let window = windows.get(event.type);
        if (window === undefined) {
          openWindow.run(channelId, event.type, now() + interval * 1000);
          window = (findWindow.get(channelId, event.type) as { id: number }).id;
          windows.set(event.type, window);
        }
        enqueueDigest.run(window, repo, JSON.stringify(event));
      }
      for (let offset = 0; offset < fresh.length; offset += batchSize) {
        const batch = fresh.slice(offset, offset + batchSize);
        enqueue.run(announcementId(repo, batch), channelId, repo, JSON.stringify(batch));
      }
    });
  }

  function persistSettlement(settlement: AnnouncementSettlement) {
    const { delivery, rejectedAttempt } = settlement;
    const { key, source } = delivery;
    if (rejectedAttempt && latestSends.get(key) !== rejectedAttempt) {
      pendingSettlements.delete(key);
      return;
    }
    try {
      if (rejectedAttempt) delivery.clearAttempt();
      else delivery.confirm();
    } catch (error) {
      pendingSettlements.set(key, settlement);
      onError(source, `保存 Discord 发送结果失败 (${String(error)})`);
      return;
    }
    pendingSettlements.delete(key);
    if (rejectedAttempt) latestSends.delete(key);
  }

  async function sendAnnouncement(content: string, nonce: string, previouslyUnconfirmed: boolean, signal: AbortSignal, delivery: Delivery) {
    signal.throwIfAborted();
    const sendSignal = AbortSignal.any([signal, AbortSignal.timeout(publishTimeoutMs)]);
    const aborted = Promise.withResolvers<never>();
    using listener = addAbortListener(sendSignal, () => aborted.reject(sendSignal.reason));
    const attempt = Symbol();
    const { key } = delivery;
    // Settle the database even if the REST promise finishes after the caller stops waiting.
    const sending = (async () => {
      if (pendingSettlements.has(key) || !delivery.markAttempt()) return;
      latestSends.set(key, attempt);
      try {
        await publish({ content, nonce }, sendSignal);
      } catch (error) {
        if (!closed && !previouslyUnconfirmed && !pendingSettlements.has(key)
          && error instanceof AnnouncementRejected && latestSends.get(key) === attempt) {
          persistSettlement({ delivery, rejectedAttempt: attempt });
        }
        throw error;
      } finally {
        if (latestSends.get(key) === attempt && pendingSettlements.get(key)?.rejectedAttempt !== attempt) latestSends.delete(key);
      }
      if (!closed) persistSettlement({ delivery });
    })();
    await Promise.race([aborted.promise, sending]);
  }

  async function publishDigests(signal: AbortSignal) {
    const blockedTypes = new Set<ProjectEvent["type"]>();
    for (const { id: window } of readyWindows.all(channelId)) {
      signal.throwIfAborted();
      const row = getWindow.get(window) as PendingDigest | undefined;
      const deliveryKeyPrefix = `digest:${window}:`;
      if (!row || (row.nonce && pendingSettlements.has(deliveryKeyPrefix + row.nonce))) continue;
      const { event_type: eventType } = row;
      if (!row.nonce && (!includedTypes.size || blockedTypes.has(eventType))) continue;
      try {
        let { content, nonce } = row;
        if (!nonce) {
          const queued = windowEvents.all(window) as StoredDigestEvent[];
          const events: DigestEvent[] = queued.map(({ repo, event }) => ({ repo, event: JSON.parse(event) as ProjectEvent }));
          const id = digestId(channelId, eventType, events.map(({ event }) => event.id));
          nonce = id.slice(0, 24);
          if (!content) {
            if (!summarizeDigest) throw new Error("缺少定时汇总摘要处理器");
            content = await summarizeDigest({
              channelId, repos, eventType, events,
              requestId: `announcement:${id}:${row.attempt}`,
              signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
            });
            if (!content) {
              retryDigest.run(window);
              throw new Error("Agent 未返回摘要");
            }
            saveDigest.run(content, window);
          }
        }
        if (!content) throw new Error("缺少已冻结的汇总正文");
        const deliveryNonce = nonce;
        await sendAnnouncement(content, deliveryNonce, Boolean(row.nonce), signal, {
          key: deliveryKeyPrefix + deliveryNonce,
          source: eventType,
          markAttempt: () => markDigestSending.run(deliveryNonce, window, row.nonce).changes > 0,
          confirm: () => confirmDigest.run(window, deliveryNonce),
          clearAttempt: () => clearDigestSending.run(window, deliveryNonce),
        });
      } catch (error) {
        if (signal.aborted) throw error;
        if (row.nonce || !(error instanceof AnnouncementRejected)) blockedTypes.add(eventType);
        onError(eventType, error instanceof Error ? error.name : "Unknown error");
      }
    }
  }

  return {
    async tick(snapshot: ProjectSnapshot, signal: AbortSignal) {
      signal.throwIfAborted();
      for (const settlement of pendingSettlements.values()) persistSettlement(settlement);
      const oldestEventAt = Date.parse(snapshot.fetchedAt) - maxEventAgeMinutes * 60_000;
      if (!Number.isFinite(oldestEventAt)) throw new Error("GitHub 快照时间无效");
      const tickStartedAt = now();
      if (dueWindow.get(channelId, tickStartedAt)) sealWindows.run(channelId, tickStartedAt);
      for (const activity of snapshot.repositories) {
        if (!subscribedRepos.has(activity.repo)) continue;
        if ("unavailable" in activity) onError(activity.repo, activity.unavailable);
        else ingest(activity.repo, activity.events, oldestEventAt);
      }
      const blockedRepos = new Set<string>();
      for (const { id: pendingId } of listPending.all(channelId)) {
        signal.throwIfAborted();
        const row = getPending.get(pendingId) as PendingAnnouncement | undefined;
        if (!row || pendingSettlements.has(row.id)) continue;
        try {
          let { id, content, attempt } = row;
          const queuedEvents = JSON.parse(row.events) as ProjectEvent[];
          if (!row.nonce && !includedTypes.size) {
            if (!queuedEvents.some((event) => Date.parse(event.at ?? "") >= oldestEventAt)) delivered.run(id);
            continue;
          }
          const events = row.nonce ? queuedEvents : queuedEvents.filter((event) => acceptsEvent(event, oldestEventAt));
          if (!events.length) {
            delivered.run(id);
            continue;
          }
          // Unconfirmed batches keep their retry window when another batch fails.
          if (!row.nonce && blockedRepos.has(row.repo)) continue;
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
              announcementTypes: immediateTypes,
              channelId: announcementIntervals ? channelId : undefined,
              requestId: `announcement:${id}:${attempt}`,
              signal: AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
            });
            if (!content) {
              incrementAttempt.run(id);
              throw new Error("Agent 未返回摘要");
            }
            saveContent.run(content, id);
          }
          const nonce = row.nonce ?? id.slice(0, 24);
          await sendAnnouncement(content, nonce, Boolean(row.nonce), signal, {
            key: id,
            source: row.repo,
            markAttempt: () => markPendingSending.run(nonce, id, row.nonce).changes > 0,
            confirm: () => delivered.run(id),
            clearAttempt: () => clearPendingSending.run(id, nonce),
          });
        } catch (error) {
          if (signal.aborted) throw error;
          if (row.nonce || !(error instanceof AnnouncementRejected)) blockedRepos.add(row.repo);
          onError(row.repo, error instanceof Error ? error.name : "Unknown error");
        }
      }
      await publishDigests(signal);
    },
    hasUnconfirmedSends() {
      return pendingSettlements.size > 0 || Boolean(unconfirmed.get(channelId, channelId));
    },
    close() {
      try {
        for (const settlement of pendingSettlements.values()) persistSettlement(settlement);
      } finally {
        db.close();
        closed = true;
        latestSends.clear();
        pendingSettlements.clear();
      }
    },
  };
}
