import { lstatSync, linkSync, mkdtempSync, rmSync, statfsSync } from "node:fs";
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

function stateFilePath(directory: string, path: string) {
  const file = posix.join(directory, posix.relative("/state", path));
  for (let parent = posix.dirname(file); parent !== directory; parent = posix.dirname(parent)) {
    const stat = statIfPresent(parent);
    if (stat && !stat.isDirectory()) throw new FeedMigrationError("状态路径包含非目录或符号链接");
  }
  return file;
}

function countHistory(db: DatabaseSync) {
  return ["repositories", "seen"].map((table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n);
}

function checkFeedCopy(db: DatabaseSync, historyCounts: ReturnType<typeof countHistory>) {
  const checked = db.prepare("PRAGMA quick_check").all();
  if (checked.length !== 1 || checked[0].quick_check !== "ok") throw new FeedMigrationError("播报库副本未通过 quick_check");
  if (countHistory(db).some((count, index) => count !== historyCounts[index])) {
    throw new FeedMigrationError("播报库副本的仓库基线或已见事件计数不一致");
  }
}

export async function migrateFeed(settingsPath: string, rollbackBytes: bigint, stateDirectory = "/state") {
  const { sharedFeedPath, channels } = await checkSettings(settingsPath);
  const shared = stateFilePath(stateDirectory, sharedFeedPath);
  const sourceFile = statIfPresent(shared);
  if (!sourceFile) return;
  if (!sourceFile.isFile()) throw new FeedMigrationError("共享播报库必须是普通文件");

  const targets = [...channels].flatMap(([channelId, channel]) => {
    const target = stateFilePath(stateDirectory, channel.feedStatePath);
    return target === shared || statIfPresent(target) ? [] : [{ channelId, target }];
  });
  if (!targets.length) return;

  // projectChannels derives each channel file alongside STATE_PATH.
  const directory = posix.dirname(shared);
  const { bavail, bsize } = statfsSync(directory, { bigint: true });
  const sourceBytes = sourceFile.size + (statIfPresent(`${shared}-wal`)?.size ?? 0n);
  // Leaving WAL mode and filtering a copy can briefly require a rollback journal.
  const copyBytes = BigInt(targets.length + 1) * sourceBytes;
  if (bavail * bsize < rollbackBytes + copyBytes) throw new FeedMigrationError("播报库迁移副本所需空间不足");

  const source = new DatabaseSync(shared, { readOnly: true });
  try {
    const historyCounts = countHistory(source);
    const queueColumns = new Set(source.prepare("PRAGMA table_info(pending_announcements)").all().map(({ name }) => name));
    const hasChannel = queueColumns.has("channel_id");
    if (hasChannel) {
      for (const { channel_id: channelId, n } of source.prepare("SELECT channel_id, count(*) AS n FROM pending_announcements GROUP BY channel_id").all()) {
        if (typeof channelId === "string" && channels.has(channelId)) continue;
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
      const stage = mkdtempSync(posix.join(directory, ".feed-migration."));
      const copy = posix.join(stage, "feed.sqlite3");
      try {
        await backup(source, copy);
        const db = new DatabaseSync(copy);
        let pendingCount = 0;
        try {
          if (db.prepare("PRAGMA journal_mode = DELETE").get()?.journal_mode !== "delete") {
            throw new FeedMigrationError("无法将播报库副本切换到 DELETE 日志模式");
          }
          if (queueColumns.size) {
            if (hasChannel) {
              db.prepare("DELETE FROM pending_announcements WHERE channel_id IS NOT ?").run(channelId);
              pendingCount = Number(db.prepare("SELECT count(*) AS n FROM pending_announcements").get()?.n);
            } else {
              db.exec("DROP TABLE pending_announcements");
            }
          }
          checkFeedCopy(db, historyCounts);
        } finally {
          db.close();
        }
        // A hard link publishes the verified copy without overwriting an existing database.
        linkSync(copy, target);
        console.log(`已迁移频道 ${channelId} 的播报库，保留 ${pendingCount} 项待发播报`);
      } finally {
        rmSync(stage, { recursive: true, force: true });
      }
    }
  } finally {
    source.close();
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
