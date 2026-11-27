import { lstatSync, linkSync, mkdtempSync, rmSync, statfsSync, unlinkSync } from "node:fs";
import { posix } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { checkSettings } from "./check_settings.ts";

function statIfPresent(path: string) {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

class FeedMigrationError extends Error {}

// Add every new table with channel_id here. Tables owned through a parent must cascade on its deletion.
// In particular, digest_events follows digest_windows via window_id ON DELETE CASCADE.
export const channelScopedFeedTables = ["pending_announcements", "digest_windows"] as const;

type DigestCounts = { windows: number; events: number };

function stateFilePath(directory: string, path: string) {
  const file = posix.join(directory, posix.relative("/state", path));
  for (let parent = posix.dirname(file); parent !== directory; parent = posix.dirname(parent)) {
    const stat = statIfPresent(parent);
    if (stat && !stat.isDirectory()) throw new FeedMigrationError("状态路径包含非目录或符号链接");
  }
  return file;
}

function removeUnchangedSidecar(path: string, kind: "WAL" | "SHM", observed: NonNullable<ReturnType<typeof statIfPresent>>) {
  const current = statIfPresent(path);
  if (!current || current.dev !== observed.dev || current.ino !== observed.ino || current.size !== observed.size) {
    console.warn(`共享播报库的 ${kind} 辅助文件在关闭连接后发生变化，已跳过清理`);
    return;
  }
  unlinkSync(path);
}

function removeEmptySourceSidecars(wal: string, shm: string, hadWal: boolean, hadShm: boolean) {
  const observedWal = statIfPresent(wal);
  if (observedWal && (!observedWal.isFile() || observedWal.size !== 0n)) return;
  const observedShm = hadShm ? undefined : statIfPresent(shm);
  // With no WAL frames, a newly created shm only contains the empty WAL index and locks.
  if (observedShm?.isFile()) removeUnchangedSidecar(shm, "SHM", observedShm);
  if (!hadWal && observedWal) removeUnchangedSidecar(wal, "WAL", observedWal);
}

function countHistory(db: DatabaseSync) {
  return ["repositories", "seen"].map((table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
}

function countDigests(db: DatabaseSync): DigestCounts {
  const counts = db.prepare(`
    SELECT (SELECT count(*) FROM digest_windows) AS windows, (SELECT count(*) FROM digest_events) AS events
  `).get()!;
  return { windows: Number(counts.windows), events: Number(counts.events) };
}

function registeredChannelTables(db: DatabaseSync) {
  // Include ordinary and generated columns while excluding virtual tables' hidden columns.
  const names = db.prepare(`
    SELECT s.name FROM main.sqlite_schema s WHERE s.type = 'table'
    AND EXISTS (
      SELECT 1 FROM pragma_table_xinfo(s.name, 'main') WHERE name = 'channel_id' COLLATE NOCASE AND hidden IN (0, 2, 3)
    )
    ORDER BY s.name
  `).all().map(({ name }) => String(name));
  const unregistered = names.filter((name) => !channelScopedFeedTables.some((table) => table === name.toLowerCase()));
  if (unregistered.length) {
    throw new FeedMigrationError(`未登记的频道归属表：${unregistered.map((name) => JSON.stringify(name)).join(", ")}。请更新迁移的频道表清单`);
  }
  const present = new Set(names.map((name) => name.toLowerCase()));
  return channelScopedFeedTables.filter((table) => present.has(table));
}

function checkFeedCopy(db: DatabaseSync, historyCounts: ReturnType<typeof countHistory>, channelId: string) {
  const channelTables = registeredChannelTables(db);
  const checked = db.prepare("PRAGMA quick_check").all();
  if (checked.length !== 1 || checked[0].quick_check !== "ok") throw new FeedMigrationError("播报库副本未通过 quick_check");
  if (countHistory(db).some((count, index) => count !== historyCounts[index])) {
    throw new FeedMigrationError("播报库副本的仓库基线或已见事件计数不一致");
  }
  for (const table of channelTables) {
    if (db.prepare(`SELECT 1 FROM ${table} WHERE channel_id IS NOT ? LIMIT 1`).get(channelId)) {
      throw new FeedMigrationError(`播报库副本的 ${table} 包含其他频道的记录`);
    }
  }
  if (channelTables.includes("digest_windows") && db.prepare(`
    SELECT 1 FROM digest_events WHERE NOT EXISTS (SELECT 1 FROM digest_windows WHERE id = digest_events.window_id) LIMIT 1
  `).get()) {
    throw new FeedMigrationError("播报库副本包含没有关联窗口的汇总事件");
  }
}

function publishCopies(copies: readonly { copy: string; target: string }[]) {
  const published: { target: string; dev: bigint; ino: bigint }[] = [];
  try {
    for (const { copy, target } of copies) {
      const { dev, ino } = lstatSync(copy, { bigint: true });
      linkSync(copy, target);
      published.push({ target, dev, ino });
    }
  } catch (error) {
    let withdrawalFailed = false;
    for (const { target, dev, ino } of published) {
      try {
        const current = statIfPresent(target);
        if (current?.dev === dev && current.ino === ino) unlinkSync(target);
      } catch (failure) {
        if ((failure as NodeJS.ErrnoException).code !== "ENOENT") withdrawalFailed = true;
      }
    }
    if (withdrawalFailed) throw new FeedMigrationError("播报库发布失败，部分迁移副本无法撤回");
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new FeedMigrationError("播报库发布失败，目标库已存在");
    throw new FeedMigrationError("播报库发布失败，已撤回本次发布的副本");
  }
}

export async function migrateFeed(settingsPath: string, rollbackBytes: bigint, stateDirectory = "/state") {
  const { sharedFeedPath, channels: { subscriptions } } = await checkSettings(settingsPath);
  if (!subscriptions.size) return;
  const shared = stateFilePath(stateDirectory, sharedFeedPath);
  const sourceFile = statIfPresent(shared);
  if (!sourceFile) return;
  if (!sourceFile.isFile()) throw new FeedMigrationError("共享播报库必须是普通文件");

  const targets = [...subscriptions].flatMap(([channelId, channel]) => {
    const target = stateFilePath(stateDirectory, channel.feedStatePath);
    return target === shared || statIfPresent(target) ? [] : [{ channelId, target }];
  });
  if (!targets.length) return;

  // projectChannels derives each channel file alongside STATE_PATH.
  const directory = posix.dirname(shared);
  const { bavail, bsize } = statfsSync(directory, { bigint: true });
  // Deployment holds the lock and has stopped the Bot. Only the migration container mounts /state during this operation.
  // This requires exclusive access to the state directory, with no other SQLite connections.
  const wal = `${shared}-wal`;
  const shm = `${shared}-shm`;
  const originalWal = statIfPresent(wal);
  const hadShm = Boolean(statIfPresent(shm));
  const sourceBytes = sourceFile.size + (originalWal?.size ?? 0n);
  // VACUUM may need two copies' worth of working space in addition to the staged databases.
  const copyBytes = BigInt(targets.length + 2) * sourceBytes;
  if (bavail * bsize < rollbackBytes + copyBytes) throw new FeedMigrationError("播报库迁移副本所需空间不足");

  const stage = mkdtempSync(posix.join(directory, ".feed-migration."));
  try {
    const copies: { copy: string; target: string; channelId: string; pendingCount: number; digests?: DigestCounts }[] = [];
    let source: DatabaseSync | undefined;
    let sharedDigests: DigestCounts | undefined;
    try {
      source = new DatabaseSync(shared, { readOnly: true });
      const channelTables = registeredChannelTables(source);
      const historyCounts = countHistory(source);
      const queueColumns = new Set(source.prepare("PRAGMA table_info(pending_announcements)").all().map(({ name }) => name));
      const hasChannel = channelTables.includes("pending_announcements");
      const digestTableCount = source.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name IN ('digest_windows', 'digest_events')").get()?.n;
      if (digestTableCount) {
        if (digestTableCount !== 2 || !channelTables.includes("digest_windows")) throw new FeedMigrationError("共享播报库的汇总表不完整");
        sharedDigests = countDigests(source);
      }
      if (hasChannel) {
        for (const { channel_id: channelId, n } of source.prepare("SELECT channel_id, count(*) AS n FROM pending_announcements GROUP BY channel_id").all()) {
          if (typeof channelId === "string" && subscriptions.has(channelId)) continue;
          if (typeof channelId === "string" && /^\d{17,20}$/.test(channelId)) console.log(`不迁移已移除频道 ${channelId} 的 ${n} 项待发播报`);
          else console.log(`不迁移目标频道无法确认的 ${n} 项待发播报`);
        }
      } else if (queueColumns.size) {
        const { n } = source.prepare("SELECT count(*) AS n FROM pending_announcements").get()!;
        if (n) console.log(`不迁移目标频道无法确认的 ${n} 项待发播报`);
      }
      const attempted = [queueColumns.has("sending") && "sending = 1", queueColumns.has("content") && "content IS NOT NULL"].filter(Boolean);
      if (attempted.length) {
        const { n } = source.prepare(`SELECT count(*) AS n FROM pending_announcements WHERE ${attempted.join(" OR ")}`).get()!;
        if (n) console.log(`共享库有 ${n} 项待发播报可能已尝试发送`);
      }

      for (const { channelId, target } of targets) {
        const filtered = posix.join(stage, "filtered.sqlite3");
        const copy = posix.join(stage, `${channelId}.sqlite3`);
        await backup(source, filtered);
        const db = new DatabaseSync(filtered, { enableForeignKeyConstraints: true });
        try {
          if (db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete") {
            throw new FeedMigrationError("无法将播报库副本切换到 DELETE 日志模式");
          }
          for (const table of channelTables) db.prepare(`DELETE FROM ${table} WHERE channel_id IS NOT ?`).run(channelId);
          if (queueColumns.size && !hasChannel) db.exec("DROP TABLE pending_announcements");
          // Rebuild onto the state filesystem so removed queue content cannot remain on free pages.
          db.prepare("VACUUM INTO ?").run(copy);
        } finally {
          db.close();
        }
        unlinkSync(filtered);
        // SQLite can skip CHECK constraints during quick_check on a read-only connection.
        const rebuilt = new DatabaseSync(copy);
        try {
          checkFeedCopy(rebuilt, historyCounts, channelId);
          const pendingCount = hasChannel ? Number(rebuilt.prepare("SELECT count(*) AS n FROM pending_announcements").get()?.n) : 0;
          const digests = sharedDigests && countDigests(rebuilt);
          copies.push({ copy, target, channelId, pendingCount, digests });
        } finally {
          rebuilt.close();
        }
      }
    } finally {
      try {
        source?.close();
      } finally {
        removeEmptySourceSidecars(wal, shm, Boolean(originalWal), hadShm);
      }
    }

    publishCopies(copies);
    for (const { channelId, pendingCount, digests } of copies) {
      console.log(`已迁移频道 ${channelId} 的播报库，保留 ${pendingCount} 项待发播报`);
      if (sharedDigests && digests) {
        console.log(`频道 ${channelId} 的定时汇总保留 ${digests.windows} 个窗口、${digests.events} 条事件，跳过 ${sharedDigests.windows - digests.windows} 个窗口、${sharedDigests.events - digests.events} 条事件`);
      }
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.umask(0o077);
  try {
    await migrateFeed(process.argv[2], BigInt(process.argv[3]));
  } catch (error) {
    console.error(error instanceof FeedMigrationError ? error.message : "共享播报库迁移失败，无法验证或发布频道副本");
    process.exitCode = 1;
  }
}
