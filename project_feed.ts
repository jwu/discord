import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { isReleaseAnnouncement, summaryRequestId, unwrapSavedEventSummary, type DigestEvent, type ProjectEvent, type ProjectSnapshot, type SummarizeDigestRequest, type SummarizeRequest,
  type SummaryGeneration, type SummaryInput, type SummaryInspection } from "./project_agent.ts";
import { defaultAnnouncementTypes } from "./project_channels.ts";

type PendingSummary = { content: string | null; attempt: number; nonce: string | null; generation_started_at: number | null };
type PendingAnnouncement = PendingSummary & { id: string; repo: string; events: string };
type DigestWindow = { id: number; event_type: ProjectEvent["type"] };
type PendingDigest = PendingSummary & DigestWindow;
type GenerationRow = { kind: "announce"; id: string } | { kind: "digest"; id: number };
type GenerationResult = { content: string | null; retryNow: boolean };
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
  monotonicNow?: () => number;
  summarize: (request: SummarizeRequest) => Promise<string | null>;
  summarizeDigest?: (request: SummarizeDigestRequest) => Promise<string | null>;
  inspectGeneration?: (generation: SummaryInput, signal: AbortSignal) => Promise<SummaryInspection>;
  abortGeneration?: (generation: SummaryGeneration, signal: AbortSignal) => Promise<void>;
  publish: (message: { content: string; nonce: string }, signal: AbortSignal) => Promise<unknown>;
  publishTimeoutMs?: number;
  onError: (source: string, reason: string) => void;
};

const batchSize = 8;
const generationWaitMs = 90_000;
const generationFreshReserveMs = 30_000;
const generationRecoveryMs = generationWaitMs - generationFreshReserveMs;
const generationRecoveryItemMs = 30_000;
const generationInspectionMs = 1_000;
const generationLifetimeMs = 30 * 60_000;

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
      // GitHub's slimmed event payloads report merges as a distinct "merged" action.
      return event.action !== undefined && ["opened", "reopened", "closed", "merged"].includes(event.action);
    case "IssuesEvent":
      return event.action !== undefined && ["opened", "reopened", "closed"].includes(event.action);
    case "ReleaseEvent":
      return isReleaseAnnouncement(event.action);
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
        nonce TEXT,
        generation_started_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS digest_windows (
        id INTEGER PRIMARY KEY,
        channel_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        due_at INTEGER NOT NULL,
        sealed INTEGER NOT NULL DEFAULT 0,
        content TEXT,
        attempt INTEGER NOT NULL DEFAULT 0,
        nonce TEXT,
        generation_started_at INTEGER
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
    if (!pendingColumns.some(({ name }) => name === "generation_started_at")) {
      db.exec("ALTER TABLE pending_announcements ADD COLUMN generation_started_at INTEGER");
    }
    const digestColumns = db.prepare("PRAGMA table_info(digest_windows)").all();
    if (!digestColumns.some(({ name }) => name === "generation_started_at")) {
      db.exec("ALTER TABLE digest_windows ADD COLUMN generation_started_at INTEGER");
    }
    if (!digestColumns.some(({ name }) => name === "nonce")) {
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
  monotonicNow = () => performance.now(), summarize, summarizeDigest, inspectGeneration, abortGeneration, publish, publishTimeoutMs = 30_000, onError,
}: FeedOptions) {
  const subscribedRepos = new Set(repos);
  const includedTypes = new Set(announcementIntervals?.keys() ?? announcementTypes ?? defaultAnnouncementTypes);
  const knownRepo = db.prepare("SELECT 1 FROM repositories WHERE name = ?");
  const addRepo = db.prepare("INSERT INTO repositories VALUES (?)");
  const recordEvent = db.prepare("INSERT OR IGNORE INTO seen VALUES (?)");
  const enqueue = db.prepare("INSERT INTO pending_announcements (id, channel_id, repo, events) VALUES (?, ?, ?, ?)");
  const listPending = db.prepare("SELECT id FROM pending_announcements WHERE channel_id = ? ORDER BY rowid");
  const getPending = db.prepare("SELECT id, repo, events, content, attempt, nonce, generation_started_at FROM pending_announcements WHERE id = ?");
  const discardPendingRepos = db.prepare(`
    DELETE FROM pending_announcements
    WHERE channel_id = ? AND sending = 0 AND generation_started_at IS NULL AND repo NOT IN (SELECT value FROM json_each(?))
  `);
  const startPendingGeneration = db.prepare("UPDATE pending_announcements SET generation_started_at = ? WHERE id = ?");
  const saveContent = db.prepare("UPDATE pending_announcements SET content = ?, generation_started_at = NULL WHERE id = ?");
  const markPendingSending = db.prepare("UPDATE pending_announcements SET sending = 1, nonce = ? WHERE id = ? AND nonce IS ?");
  const clearPendingSending = db.prepare("UPDATE pending_announcements SET sending = 0, nonce = NULL WHERE id = ? AND nonce = ?");
  const narrowPending = db.prepare("UPDATE pending_announcements SET id = ?, events = ?, content = NULL, attempt = 0, generation_started_at = NULL WHERE id = ?");
  const incrementAttempt = db.prepare("UPDATE pending_announcements SET attempt = attempt + 1, content = NULL, generation_started_at = NULL WHERE id = ?");
  const delivered = db.prepare("DELETE FROM pending_announcements WHERE id = ?");
  const openWindow = db.prepare("INSERT OR IGNORE INTO digest_windows (channel_id, event_type, due_at) VALUES (?, ?, ?)");
  const findWindow = db.prepare("SELECT id FROM digest_windows WHERE channel_id = ? AND event_type = ? AND sealed = 0");
  const enqueueDigest = db.prepare("INSERT INTO digest_events (window_id, repo, event) VALUES (?, ?, ?)");
  const dueWindow = db.prepare("SELECT 1 FROM digest_windows WHERE channel_id = ? AND sealed = 0 AND due_at <= ? LIMIT 1");
  const sealWindows = db.prepare("UPDATE digest_windows SET sealed = 1 WHERE channel_id = ? AND sealed = 0 AND due_at <= ?");
  const listWindows = db.prepare(`
    SELECT id, event_type FROM digest_windows WHERE channel_id = ? AND nonce IS NULL AND generation_started_at IS NULL
  `);
  const readyWindows = db.prepare("SELECT id FROM digest_windows WHERE channel_id = ? AND sealed = 1 ORDER BY id");
  const getWindow = db.prepare("SELECT id, event_type, content, attempt, nonce, generation_started_at FROM digest_windows WHERE id = ?");
  const windowRepos = db.prepare("SELECT DISTINCT repo FROM digest_events WHERE window_id = ?");
  const windowEvents = db.prepare("SELECT repo, event FROM digest_events WHERE window_id = ? ORDER BY rowid");
  const removeDigestRepo = db.prepare("DELETE FROM digest_events WHERE window_id = ? AND repo = ?");
  const startDigestGeneration = db.prepare("UPDATE digest_windows SET generation_started_at = ? WHERE id = ?");
  const saveDigest = db.prepare("UPDATE digest_windows SET content = ?, generation_started_at = NULL WHERE id = ?");
  const markDigestSending = db.prepare("UPDATE digest_windows SET nonce = ? WHERE id = ? AND nonce IS ?");
  const clearDigestSending = db.prepare("UPDATE digest_windows SET nonce = NULL WHERE id = ? AND nonce = ?");
  const confirmDigest = db.prepare("DELETE FROM digest_windows WHERE id = ? AND nonce = ?");
  const retryDigest = db.prepare("UPDATE digest_windows SET attempt = attempt + 1, content = NULL, generation_started_at = NULL WHERE id = ?");
  const resetDigest = db.prepare("UPDATE digest_windows SET content = NULL, attempt = 0, generation_started_at = NULL WHERE id = ?");
  const discardDigest = db.prepare("DELETE FROM digest_windows WHERE id = ?");
  const unconfirmed = db.prepare(`
    SELECT 1 FROM pending_announcements WHERE channel_id = ? AND sending = 1
    UNION ALL
    SELECT 1 FROM digest_windows WHERE channel_id = ? AND nonce IS NOT NULL
    LIMIT 1
  `);
  const listGenerations = db.prepare(`
    SELECT 'announce' AS kind, id, generation_started_at, rowid AS queue_order
    FROM pending_announcements WHERE channel_id = ? AND generation_started_at IS NOT NULL
    UNION ALL
    SELECT 'digest', id, generation_started_at, id
    FROM digest_windows WHERE channel_id = ? AND generation_started_at IS NOT NULL
    ORDER BY generation_started_at, kind, queue_order
  `);
  const unsettledGenerations = db.prepare(`
    SELECT 1 FROM pending_announcements WHERE channel_id = ? AND generation_started_at IS NOT NULL
    UNION ALL
    SELECT 1 FROM digest_windows WHERE channel_id = ? AND generation_started_at IS NOT NULL
    LIMIT 1
  `);
  const latestSends = new Map<string, symbol>();
  const pendingSettlements = new Map<string, AnnouncementSettlement>();
  const deferredGenerations = new Set<string | number>();
  const recoveryTail = new Set<string | number>();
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

  function narrowAnnouncement(row: PendingAnnouncement, events: ProjectEvent[]) {
    const id = announcementId(row.repo, events);
    narrowPending.run(id, JSON.stringify(events), row.id);
    return id;
  }

  function transaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function filterDigest({ id, event_type: eventType }: DigestWindow) {
    const queuedRepos = windowRepos.all(id) as { repo: string }[];
    const removedRepos = queuedRepos.filter(({ repo }) => !subscribedRepos.has(repo));
    if ((includedTypes.size && !includedTypes.has(eventType)) || removedRepos.length === queuedRepos.length) {
      discardDigest.run(id);
      return "removed";
    }
    if (!removedRepos.length) return "unchanged";
    for (const { repo } of removedRepos) removeDigestRepo.run(id, repo);
    resetDigest.run(id);
    return "narrowed";
  }

  // A paused channel keeps its unsent windows until it has an active subscription again.
  if (includedTypes.size) {
    transaction(() => {
      discardPendingRepos.run(channelId, JSON.stringify(repos));
      for (const window of listWindows.all(channelId) as DigestWindow[]) filterDigest(window);
    });
  }

  async function resumeGeneration(generation: SummaryInput, startedAt: number, signal: AbortSignal, deadline: number,
    resume: (signal: AbortSignal) => Promise<string | null>): Promise<GenerationResult> {
    function checkDeadline() {
      signal.throwIfAborted();
      if (monotonicNow() >= deadline) throw new DOMException("摘要生成恢复超时", "TimeoutError");
    }
    const remaining = startedAt + generationLifetimeMs - now();
    if (remaining > 0) {
      const waitSignal = remaining < generationWaitMs ? AbortSignal.any([signal, AbortSignal.timeout(remaining)]) : signal;
      const content = await resume(waitSignal);
      waitSignal.throwIfAborted();
      checkDeadline();
      return { content, retryNow: false };
    }

    if (!inspectGeneration) throw new Error("缺少摘要生成状态查询处理器");
    const original = await inspectGeneration(generation, signal);
    checkDeadline();
    if (original.status === "settled") return { content: original.content, retryNow: false };
    if (original.status === "missing") return { content: null, retryNow: true };

    if (!abortGeneration) throw new Error("缺少摘要生成中止处理器");
    await abortGeneration(generation, signal);
    checkDeadline();
    const afterAbort = await inspectGeneration(generation, signal);
    checkDeadline();
    if (afterAbort.status === "running") throw new Error("超期摘要会话仍在运行");
    console.warn(`频道 ${channelId} 的 ${generation.kind} 摘要生成超期，已确认会话空闲 (${generation.batchId}:${generation.attempt})`);
    return { content: afterAbort.status === "settled" ? afterAbort.content : null, retryNow: true };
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

  function readDigestEvents(window: number): DigestEvent[] {
    const queued = windowEvents.all(window) as StoredDigestEvent[];
    return queued.map(({ repo, event }) => ({ repo, event: JSON.parse(event) as ProjectEvent }));
  }

  // The agent checks for an existing submission before preparing details for a new or interrupted attempt.
  function summarizeWindow(eventType: ProjectEvent["type"], events: DigestEvent[], batchId: string, attempt: number, signal: AbortSignal, lookupDetails = true) {
    if (!summarizeDigest) throw new Error("缺少定时汇总摘要处理器");
    return summarizeDigest({ channelId, eventType, events, batchId, attempt, requestId: summaryRequestId(batchId, attempt), signal, lookupDetails });
  }

  function summarizeBatch(repo: string, events: ProjectEvent[], batchId: string, attempt: number, signal: AbortSignal, lookupDetails = true) {
    return summarize({ repo, events, batchId, attempt, requestId: summaryRequestId(batchId, attempt), signal, lookupDetails });
  }

  function currentAnnouncementEvents(row: PendingAnnouncement, events: ProjectEvent[], oldestEventAt: number, recovered = false) {
    if (row.nonce) return events;
    if ((includedTypes.size || recovered) && !subscribedRepos.has(row.repo)) return [];
    return events.filter((event) => includedTypes.size ? acceptsEvent(event, oldestEventAt) : Date.parse(event.at ?? "") >= oldestEventAt);
  }

  async function recoverGenerations(oldestEventAt: number, signal: AbortSignal) {
    const failed = new Set<string | number>();

    async function resolve(generation: SummaryInput, startedAt: number, waitSignal: AbortSignal, deadline: number | undefined,
      summarize: (signal: AbortSignal) => Promise<string | null>) {
      if (deadline !== undefined) return resumeGeneration(generation, startedAt, waitSignal, deadline, summarize);
      const inspected = await inspectGeneration?.(generation, waitSignal);
      waitSignal.throwIfAborted();
      if (inspected?.status === "settled") return { content: inspected.content, retryNow: false };
    }

    function recordFailure(id: string | number, source: string, error: unknown, retry: boolean) {
      signal.throwIfAborted();
      if (retry) {
        recoveryTail.delete(id);
        recoveryTail.add(id);
      }
      failed.add(id);
      onError(source, error instanceof Error ? error.name : "Unknown error");
    }

    async function recover(item: GenerationRow, waitSignal: AbortSignal, deadline?: number) {
      if (item.kind === "announce") {
        const row = getPending.get(item.id) as PendingAnnouncement | undefined;
        if (!row || row.generation_started_at === null) return;
        const { id, repo, attempt } = row;
        try {
          const queued = JSON.parse(row.events) as ProjectEvent[];
          const events = currentAnnouncementEvents(row, queued, oldestEventAt, true);
          const result = await resolve({ kind: "announce", batchId: id, attempt }, row.generation_started_at, waitSignal, deadline,
            (resumeSignal) => summarizeBatch(repo, queued, id, attempt, resumeSignal, events.length === queued.length));
          if (!result) return;
          recoveryTail.delete(id);
          failed.delete(id);
          if (!events.length) delivered.run(id);
          else if (events.length !== queued.length) {
            deferredGenerations.add(narrowAnnouncement(row, events));
          } else if (result.content) saveContent.run(result.content, id);
          else {
            incrementAttempt.run(id);
            if (result.retryNow) deferredGenerations.add(id);
            else recordFailure(id, repo, new Error("Agent 未返回摘要"), false);
          }
        } catch (error) {
          recordFailure(id, repo, error, deadline !== undefined);
        }
        return;
      }

      const row = getWindow.get(item.id) as PendingDigest | undefined;
      if (!row || row.generation_started_at === null) return;
      const { id: window, event_type: eventType, attempt } = row;
      try {
        const events = readDigestEvents(window);
        const batchId = digestId(channelId, eventType, events.map(({ event }) => event.id));
        const lookupDetails = (!includedTypes.size || includedTypes.has(eventType)) && events.every(({ repo }) => subscribedRepos.has(repo));
        const result = await resolve({ kind: "digest", channelId, eventType, events, batchId, attempt }, row.generation_started_at, waitSignal, deadline,
          (resumeSignal) => summarizeWindow(eventType, events, batchId, attempt, resumeSignal, lookupDetails));
        if (!result) return;
        recoveryTail.delete(window);
        failed.delete(window);
        const filtered = row.nonce ? "unchanged" : transaction(() => filterDigest(row));
        if (filtered === "removed") return;
        if (filtered === "narrowed") deferredGenerations.add(window);
        else if (result.content) saveDigest.run(result.content, window);
        else {
          retryDigest.run(window);
          if (result.retryNow) deferredGenerations.add(window);
          else recordFailure(window, eventType, new Error("Agent 未返回摘要"), false);
        }
      } catch (error) {
        recordFailure(window, eventType, error, deadline !== undefined);
      }
    }

    const ordered = listGenerations.all(channelId, channelId) as GenerationRow[];
    const first = new Map(ordered.map((item) => [item.id, item]));
    const tail: GenerationRow[] = [];
    for (const id of recoveryTail) {
      const item = first.get(id);
      if (!item) recoveryTail.delete(id);
      else {
        first.delete(id);
        tail.push(item);
      }
    }
    const start = monotonicNow();
    const recoveryDeadline = start + generationRecoveryMs;
    let usedItemAllowance = false;
    // Pending work keeps its age order until a failed wait moves it behind the other items.
    for (const item of [...first.values(), ...tail]) {
      signal.throwIfAborted();
      const itemStart = monotonicNow();
      if (itemStart >= recoveryDeadline) break;
      const deadline = Math.min(itemStart + generationRecoveryItemMs, recoveryDeadline);
      const itemSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(deadline - itemStart))]);
      await recover(item, itemSignal, deadline);
      usedItemAllowance ||= itemSignal.aborted || monotonicNow() >= deadline;
    }
    const recoveryUsed = Math.min(generationRecoveryMs, monotonicNow() - start);
    // This separate allowance only reads terminal results, even when the model wait timed out.
    if (inspectGeneration && (usedItemAllowance || recoveryUsed === generationRecoveryMs)) {
      const probeDeadline = monotonicNow() + generationInspectionMs;
      const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(generationInspectionMs)]);
      for (const item of listGenerations.all(channelId, channelId) as GenerationRow[]) {
        signal.throwIfAborted();
        if (probeSignal.aborted || monotonicNow() >= probeDeadline) break;
        await recover(item, probeSignal);
      }
    }
    return { failed, recoveryUsed };
  }

  async function repairSavedSummary(generation: SummaryInput, signal: AbortSignal, save: (content: string) => void,
    advanceAttempt: () => void, regenerate: (attempt: number) => Promise<string>) {
    const inspected = await inspectGeneration?.(generation, signal);
    signal.throwIfAborted();
    if (inspected?.status === "settled" && inspected.content) {
      save(inspected.content);
      return inspected.content;
    }
    advanceAttempt();
    return regenerate(generation.attempt + 1);
  }

  async function generateAnnouncement(id: string, repo: string, events: ProjectEvent[], attempt: number, signal: AbortSignal) {
    startPendingGeneration.run(now(), id);
    const content = await summarizeBatch(repo, events, id, attempt, signal);
    if (!content) {
      incrementAttempt.run(id);
      throw new Error("Agent 未返回摘要");
    }
    saveContent.run(content, id);
    return content;
  }

  async function generateDigest(window: number, eventType: ProjectEvent["type"], events: DigestEvent[], batchId: string, attempt: number, signal: AbortSignal) {
    if (!summarizeDigest) throw new Error("缺少定时汇总摘要处理器");
    startDigestGeneration.run(now(), window);
    const content = await summarizeWindow(eventType, events, batchId, attempt, signal);
    if (!content) {
      retryDigest.run(window);
      throw new Error("Agent 未返回摘要");
    }
    saveDigest.run(content, window);
    return content;
  }

  async function generateDeferred(oldestEventAt: number, signal: AbortSignal, generationSignal: () => AbortSignal | undefined, failed: Set<string | number>) {
    // Unstarted work deferred by the budget gets the next available slot ahead of new arrivals.
    for (const id of deferredGenerations) {
      signal.throwIfAborted();
      const waitSignal = generationSignal();
      if (!waitSignal) break;
      deferredGenerations.delete(id);
      if (!includedTypes.size) continue;
      if (typeof id === "string") {
        const row = getPending.get(id) as PendingAnnouncement | undefined;
        if (!row || row.content || row.generation_started_at !== null) continue;
        let key = id;
        try {
          const queued = JSON.parse(row.events) as ProjectEvent[];
          const events = currentAnnouncementEvents(row, queued, oldestEventAt);
          if (!events.length) {
            delivered.run(key);
            continue;
          }
          let attempt = row.attempt;
          if (events.length !== queued.length) {
            key = narrowAnnouncement(row, events);
            attempt = 0;
          }
          await generateAnnouncement(key, row.repo, events, attempt, waitSignal);
        } catch (error) {
          if (signal.aborted) throw error;
          failed.add(key);
          onError(row.repo, error instanceof Error ? error.name : "Unknown error");
        }
      } else {
        const row = getWindow.get(id) as PendingDigest | undefined;
        if (!row || row.content || row.generation_started_at !== null) continue;
        try {
          const events = readDigestEvents(id);
          const batchId = digestId(channelId, row.event_type, events.map(({ event }) => event.id));
          await generateDigest(id, row.event_type, events, batchId, row.attempt, waitSignal);
        } catch (error) {
          if (signal.aborted) throw error;
          failed.add(id);
          onError(row.event_type, error instanceof Error ? error.name : "Unknown error");
        }
      }
    }
  }

  async function publishDigests(signal: AbortSignal, generationSignal: () => AbortSignal | undefined, failed: ReadonlySet<string | number>) {
    const blockedTypes = new Set<ProjectEvent["type"]>();
    for (const { id: window } of readyWindows.all(channelId) as { id: number }[]) {
      signal.throwIfAborted();
      const row = getWindow.get(window) as PendingDigest | undefined;
      const deliveryKeyPrefix = `digest:${window}:`;
      if (!row || (row.nonce && pendingSettlements.has(deliveryKeyPrefix + row.nonce))) continue;
      const { event_type: eventType } = row;
      if (!row.nonce && (!includedTypes.size || blockedTypes.has(eventType))) continue;
      if (row.generation_started_at !== null || failed.has(window)) {
        blockedTypes.add(eventType);
        continue;
      }
      try {
        let { content, nonce } = row;
        if (content) content = unwrapSavedEventSummary(content);
        if (!nonce || !content) {
          const events = readDigestEvents(window);
          const id = digestId(channelId, eventType, events.map(({ event }) => event.id));
          if (!content) {
            const waitSignal = generationSignal();
            if (!waitSignal) {
              if (!row.content) deferredGenerations.add(window);
              blockedTypes.add(eventType);
              continue;
            }
            if (row.content) {
              content = await repairSavedSummary({ kind: "digest", channelId, eventType, events, batchId: id, attempt: row.attempt },
                waitSignal, (repaired) => saveDigest.run(repaired, window), () => retryDigest.run(window),
                (attempt) => generateDigest(window, eventType, events, id, attempt, waitSignal));
            } else {
              content = await generateDigest(window, eventType, events, id, row.attempt, waitSignal);
            }
          }
          nonce ??= id.slice(0, 24);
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
      const { failed, recoveryUsed } = await recoverGenerations(oldestEventAt, signal);
      const freshBudget = generationWaitMs - recoveryUsed;
      const freshDeadline = monotonicNow() + freshBudget;
      const waitSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.ceil(freshBudget))]);
      const generationSignal = () => !waitSignal.aborted && monotonicNow() < freshDeadline ? waitSignal : undefined;
      await generateDeferred(oldestEventAt, signal, generationSignal, failed);

      const blockedRepos = new Set<string>();
      for (const { id: pendingId } of listPending.all(channelId)) {
        signal.throwIfAborted();
        const row = getPending.get(pendingId) as PendingAnnouncement | undefined;
        if (!row || pendingSettlements.has(row.id)) continue;
        if (row.generation_started_at !== null || failed.has(row.id)) {
          blockedRepos.add(row.repo);
          continue;
        }
        try {
          let { id, content, attempt } = row;
          let savedContent = Boolean(content);
          if (content) content = unwrapSavedEventSummary(content);
          const queued = JSON.parse(row.events) as ProjectEvent[];
          const events = currentAnnouncementEvents(row, queued, oldestEventAt);
          if (!events.length) {
            delivered.run(id);
            continue;
          }
          // Unconfirmed Discord sends keep their retry window when another batch fails.
          if (!row.nonce && (!includedTypes.size || blockedRepos.has(row.repo))) continue;
          if (events.length !== queued.length) {
            id = narrowAnnouncement(row, events);
            content = null;
            savedContent = false;
            attempt = 0;
          }
          if (!content) {
            const waitSignal = generationSignal();
            if (!waitSignal) {
              if (!savedContent) deferredGenerations.add(id);
              blockedRepos.add(row.repo);
              continue;
            }
            if (savedContent) {
              content = await repairSavedSummary({ kind: "announce", batchId: id, attempt }, waitSignal,
                (repaired) => saveContent.run(repaired, id), () => incrementAttempt.run(id),
                (nextAttempt) => generateAnnouncement(id, row.repo, events, nextAttempt, waitSignal));
            } else {
              content = await generateAnnouncement(id, row.repo, events, attempt, waitSignal);
            }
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
      await publishDigests(signal, generationSignal, failed);
    },
    hasUnconfirmedSends() {
      return pendingSettlements.size > 0 || Boolean(unconfirmed.get(channelId, channelId));
    },
    hasUnsettledGenerations() {
      return deferredGenerations.size > 0 || Boolean(unsettledGenerations.get(channelId, channelId));
    },
    close() {
      try {
        for (const settlement of pendingSettlements.values()) persistSettlement(settlement);
      } finally {
        db.close();
        closed = true;
        latestSends.clear();
        pendingSettlements.clear();
        deferredGenerations.clear();
        recoveryTail.clear();
      }
    },
  };
}
