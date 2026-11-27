import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkSettings } from "../check_settings.ts";
import { channelScopedFeedTables, migrateFeed } from "../migrate_feed.ts";
import type { ProjectEvent } from "../project_agent.ts";
import { projectChannels } from "../project_channels.ts";
import { openProjectFeed } from "../project_feed.ts";
import { deploy, openPrivateSettings, parseDeployArgs } from "./deploy.ts";

const repo = fileURLToPath(new URL("../", import.meta.url));
const script = fileURLToPath(new URL("./deploy-remote.sh", import.meta.url));
const dispatcher = fileURLToPath(new URL("./deploy-stub.mjs", import.meta.url));
const oldId = "1".repeat(64);
const candidateId = "2".repeat(64);
const bot = "discord-bot.service";
const egress = "discord-bot-egress.service";
const secret = "fake-test-token-for-redaction";
const validSettings = {
  DISCORD_BOT_TOKEN: secret,
  DISCORD_GUILD_ID: "123456789012345678",
  DISCORD_CHANNEL_REPOS: { "123456789012345679": ["sample/repo"] },
  DISCORD_MODEL_PROVIDER: "magpie",
  STATE_PATH: "/state/github-discord.sqlite3",
  DISCORD_ASK_STATE_PATH: "/state/ask.sqlite3",
};

function tempDir(context: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "discord-deploy-test-"));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("deployment parses defaults, stable versions, alternate paths, and rollback", () => {
  assert.deepEqual(parseDeployArgs(["v1.2.3"]), {
    tag: "v1.2.3", host: "macmini-2012", remoteDir: "/home/jwu/dev/jwu/discord", settings: "./settings.json", dryRun: false, rollback: false,
  });
  const options = parseDeployArgs(["--host", "alice@example", "--settings", "private config", "--remote-dir", "/work/a b", "v1.3.0", "--dry-run"]);
  assert.equal(options.host, "alice@example");
  assert.equal(options.remoteDir, "/work/a b");
  assert.equal(options.settings, "private config");
  assert.equal(options.dryRun, true);
  assert.equal(parseDeployArgs(["--rollback"]).rollback, true);
  for (const args of [[], ["1.0.0"], ["v1.0.0-beta"], ["v1.0.0\n"], ["v1.0"], ["v1.0.0", "v1.0.1"], ["v1.0.0", "--bad"],
    ["v1.0.0", "--dry-run", "--dry-run"], ["v1.0.0", "--host"], ["v1.0.0", "--host", "-o"], ["v1.0.0", "--remote-dir", "foo"],
    ["v1.0.0", "--rollback"], ["--rollback", "--dry-run"], ["--rollback", "--settings", "foo"]]) {
    assert.throws(() => parseDeployArgs(args));
  }
});

test("private config is sent through the SSH descriptor with strict host key checks", async (context) => {
  const settings = join(tempDir(context), "fake-config");
  writeFileSync(settings, secret, { mode: 0o600 });
  const options = parseDeployArgs(["v1.2.3", "--settings", settings, "--remote-dir", "/work/a b's", "--dry-run"]);
  let calls = 0;
  assert.equal(await deploy(options, async (args, fd) => {
    calls++;
    assert.deepEqual(args.slice(0, -1), ["-T", "-o", "StrictHostKeyChecking=yes", "-o", "BatchMode=yes", "--", "macmini-2012"]);
    assert.ok(args.at(-1)?.includes("'dry-run' '/work/a b'\\''s' 'v1.2.3'"));
    assert.equal(args.join(" ").includes(secret), false);
    assert.equal(args.join(" ").includes(settings), false);
    assert.equal(typeof fd, "number");
    assert.equal(readFileSync(fd!, "utf8"), secret);
    return 17;
  }), 17);
  assert.equal(calls, 1);
  const fd = openPrivateSettings(settings);
  assert.equal(fstatSync(fd).mode & 0o7777, 0o600);
  closeSync(fd);
  chmodSync(settings, 0o640);
  await assert.rejects(deploy(options, async () => { calls++; return 0; }), /0600/);
  assert.equal(calls, 1);
  assert.throws(() => openPrivateSettings(dirname(settings)), /0600/);
  assert.equal(await deploy(parseDeployArgs(["--rollback"]), async (args, fd) => {
    assert.equal(fd, undefined);
    assert.ok(args.at(-1)?.endsWith("'rollback' '/home/jwu/dev/jwu/discord' ''"));
    return 0;
  }), 0);
});

test("config validation reuses channel parsing and restricts both database paths", async (context) => {
  const path = join(tempDir(context), "fake-config");
  writeFileSync(path, JSON.stringify(validSettings));
  await checkSettings(path);
  for (const [changes, error] of [
    [{ STATE_PATH: "relative.sqlite3" }, /STATE_PATH/],
    [{ STATE_PATH: "/state/sub/../../outside" }, /STATE_PATH/],
    [{ DISCORD_ASK_STATE_PATH: "/state/" }, /DISCORD_ASK_STATE_PATH/],
    [{ DISCORD_ASK_STATE_PATH: ":memory:" }, /DISCORD_ASK_STATE_PATH/],
    [{ DISCORD_CHANNEL_REPOS: { [secret]: ["sample/repo"] } }, /DISCORD_CHANNEL_REPOS/],
  ] as const) {
    writeFileSync(path, JSON.stringify({ ...validSettings, ...changes }));
    await assert.rejects(checkSettings(path), (reason: Error) => error.test(reason.message) && !reason.message.includes(secret));
  }
});

test("validates ask-only and mixed channels without requiring an unused feed path", async (context) => {
  const path = join(tempDir(context), "fake-config");
  const askId = "123456789012345680";
  const feedId = "123456789012345679";
  const askOnly = { ...validSettings, DISCORD_CHANNEL_REPOS: undefined, STATE_PATH: undefined, DISCORD_ASK_CHANNELS: [askId] };
  const check = (settings: Record<string, unknown>) => {
    writeFileSync(path, JSON.stringify(settings));
    return checkSettings(path);
  };

  const { channels } = await check(askOnly);
  assert.deepEqual(channels.askChannels, new Set([askId]));
  assert.equal(channels.subscriptions.size, 0);
  assert.equal((await check({ ...askOnly, DISCORD_CHANNEL_REPOS: {} })).channels.subscriptions.size, 0);
  const mixed = await check({ ...validSettings, DISCORD_ASK_CHANNELS: [askId] });
  assert.deepEqual([...mixed.channels.subscriptions.keys()], [feedId]);
  assert.deepEqual([...mixed.channels.askChannels], [askId]);
  await assert.rejects(check({ ...askOnly, DISCORD_ASK_STATE_PATH: undefined }), /DISCORD_ASK_STATE_PATH/);
  await assert.rejects(check({ ...validSettings, STATE_PATH: undefined, DISCORD_ASK_CHANNELS: [askId] }), /STATE_PATH/);
  for (const value of [null, askId, [Number(askId)], ["short"], [` ${askId}`], [askId, askId], []]) {
    await assert.rejects(check({ ...askOnly, DISCORD_ASK_CHANNELS: value }), /DISCORD_ASK_CHANNELS/);
  }
  await assert.rejects(check({ ...askOnly, DISCORD_ASK_CHANNELS: undefined }), /DISCORD_ASK_CHANNELS/);
  await assert.rejects(check({ ...validSettings, DISCORD_ASK_CHANNELS: [feedId] }), /DISCORD_ASK_CHANNELS/);
  await assert.rejects(check({ ...askOnly, DISCORD_CHANNEL_REPOS: { [feedId]: { repos: [], events: [] } } }), /DISCORD_CHANNEL_REPOS/);
});

test("an ask-only configuration skips feed migration before inspecting the shared path", async (context) => {
  const directory = tempDir(context);
  const path = join(directory, "fake-config");
  mkdirSync(join(directory, "github-discord.sqlite3"));
  writeFileSync(path, JSON.stringify({
    ...validSettings, DISCORD_CHANNEL_REPOS: undefined, DISCORD_ASK_CHANNELS: ["123456789012345680"],
  }));
  await migrateFeed(path, 0n, directory);
  assert.deepEqual(readdirSync(directory).sort(), ["fake-config", "github-discord.sqlite3"]);
});

test("config validation accepts all three spellings of a message database path", async (context) => {
  const path = join(tempDir(context), "fake-config");
  for (const filename of ["questions", "questions.sqlite3", "questions.messages.sqlite3"]) {
    writeFileSync(path, JSON.stringify({ ...validSettings, DISCORD_ASK_STATE_PATH: `/state/${filename}` }));
    await checkSettings(path);
    writeFileSync(path, JSON.stringify({ ...validSettings, DISCORD_ASK_STATE_PATH: `/state/../${filename}` }));
    await assert.rejects(checkSettings(path), /DISCORD_ASK_STATE_PATH/);
  }
});

const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

function fixture(context: { after: (fn: () => void) => void }, existing = true) {
  const root = realpathSync(tempDir(context));
  const home = join(root, "home");
  const path = join(root, "bin");
  const checkout = join(root, "git checkout");
  for (const dir of [home, path, checkout]) mkdirSync(dir);
  const releases = join(home, ".local/share/discord-bot-releases");
  const state = join(home, ".local/share/discord-bot");
  const files = [
    ".config/discord-bot/settings.json", ".config/containers/systemd/discord-bot.container",
    ".config/systemd/user/discord-bot-egress.service", ".local/lib/discord-bot/egress-relay.mjs",
  ].map((file) => join(home, file));
  const database = ["feed.sqlite3", "feed.sqlite3-wal", "feed.sqlite3-shm", "ask.sqlite3"].map((file) => join(state, file));
  const mark = (name: string, value: string) => writeFileSync(join(root, name), value);
  const read = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : "";
  const unmark = (name: string) => rmSync(join(root, name), { force: true });
  for (const cmd of ["uname", "id", "stat", "du", "df", "mktemp", "mv", "flock", "loginctl", "node", "gh", "git", "podman", "systemctl"]) {
    writeFileSync(join(path, cmd), `#!/bin/sh\nif ( : <&8 ) 2>/dev/null; then echo 'child unexpectedly inherited FD 8' >&2; exit 96; fi\nexec ${shellQuote(process.execPath)} ${shellQuote(dispatcher)} ${cmd} "$@"\n`, { mode: 0o700 });
  }
  writeFileSync(join(path, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  if (existing) {
    for (const file of files) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `old ${file.split("/").at(-1)}`, { mode: file === files[0] ? 0o600 : 0o644 });
    }
    mkdirSync(state, { recursive: true });
    database.forEach((file, index) => writeFileSync(file, `original data ${index}`));
    mark(bot, "active");
    mark(egress, "active");
    mark("local-id", oldId);
    mark("container-image", oldId);
  }
  const start = (mode: string, settings: unknown) => {
    const child = spawn("/bin/bash", [script, mode, checkout, mode === "rollback" ? "" : "v1.2.3"], {
      detached: true,
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      env: { ...process.env, HOME: home, PATH: `${path}:/usr/bin:/bin`, XDG_CONFIG_HOME: "", XDG_DATA_HOME: "", STUB_ROOT: root, STUB_REPO: repo },
    });
    const result = new Promise<{ status: number | null; stdout: string; stderr: string }>((done, fail) => {
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (data) => { stdout += data; });
      child.stderr.setEncoding("utf8").on("data", (data) => { stderr += data; });
      child.stdin.on("error", fail);
      child.stdin.end(mode === "rollback" ? "" : JSON.stringify(settings));
      child.on("error", fail);
      child.on("close", (status) => {
        assert.equal((stdout + stderr).includes(secret), false);
        done({ status, stdout, stderr });
      });
    });
    async function waitForCheckpoint(name: string) {
      const input = child.stdio[3];
      assert.ok(input instanceof Readable);
      const lines = createInterface({ input });
      const deadline = AbortSignal.timeout(60_000);
      try {
        const [line] = await Promise.race([
          once(lines, "line", { signal: deadline }),
          result.then(({ status, stderr }) => assert.fail(`Deploy exited with ${status} before ${name}\n${stderr}`)),
        ]);
        const [checkpoint, checkpointPath] = JSON.parse(line) as [string, string];
        assert.equal(checkpoint, name);
        return checkpointPath;
      } catch (error) {
        if (deadline.aborted) assert.fail(`Deploy did not reach ${name} within 60 seconds`);
        throw error;
      } finally {
        lines.close();
      }
    }
    return { child, result, waitForCheckpoint };
  };
  const run = (mode = "deploy", settings: unknown = validSettings) => start(mode, settings).result;
  const pointer = (key: string) => readFileSync(join(releases, "active"), "utf8").split("\n").find((line) => line.startsWith(`${key} `))!.split(" ")[1];
  return { releases, files, database, mark, read, unmark, start, run, pointer };
}

const channelA = "123456789012345679";
const channelB = "123456789012345680";
const removedChannel = "123456789012345681";
const migrationSettings = {
  ...validSettings,
  DISCORD_CHANNEL_REPOS: { ...validSettings.DISCORD_CHANNEL_REPOS, [channelB]: ["sample/repo"] },
};

function seedSharedFeed(path: string, schema: "base" | "queue" | "unrouted" | "bad-check" | "bad-second-copy") {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE repositories (name TEXT PRIMARY KEY);
      CREATE TABLE seen (id TEXT PRIMARY KEY CHECK (id != 'broken'));
      INSERT INTO repositories VALUES ('sample/repo');
      INSERT INTO seen VALUES ('seen-a'), ('seen-b');
    `);
    if (schema === "bad-check") db.exec("PRAGMA ignore_check_constraints = ON; INSERT INTO seen VALUES ('broken');");
    if (schema === "unrouted") db.exec("CREATE TABLE pending_announcements (id TEXT PRIMARY KEY); INSERT INTO pending_announcements VALUES ('unknown');");
    if (schema !== "queue" && schema !== "bad-second-copy") return;
    db.exec(`
      CREATE TABLE pending_announcements (
        id TEXT PRIMARY KEY,
        channel_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        events TEXT NOT NULL,
        content TEXT,
        attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0)
      );
    `);
    const insert = db.prepare("INSERT INTO pending_announcements VALUES (?, ?, 'sample/repo', '[]', ?, ?)");
    insert.run("pending-a", channelA, "private queued summary", 2);
    if (schema === "bad-second-copy") db.exec("PRAGMA ignore_check_constraints = ON");
    insert.run("pending-b", channelB, null, schema === "bad-second-copy" ? -1 : 0);
    insert.run("pending-removed", removedChannel, null, 0);
  } finally {
    db.close();
  }
}

function readFeed(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const hasQueue = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'pending_announcements'").get();
    const pending = hasQueue ? db.prepare("SELECT id FROM pending_announcements ORDER BY id").all().map(({ id }) => id) : [];
    return {
      repositories: db.prepare("SELECT name FROM repositories").all().map(({ name }) => name),
      seen: db.prepare("SELECT id FROM seen ORDER BY id").all().map(({ id }) => id),
      pending,
    };
  } finally {
    db.close();
  }
}

test("first deployment migrates tagged pending items to separate channel databases and keeps the shared source", async (context) => {
  const env = fixture(context);
  const directory = dirname(env.database[0]);
  const source = join(directory, "github-discord.sqlite3");
  seedSharedFeed(source, "queue");
  const original = readFileSync(source);
  const preview = await env.run("dry-run", migrationSettings);
  assert.equal(preview.status, 0, preview.stdout + preview.stderr);
  assert.equal(existsSync(join(directory, `github-discord.${channelA}.sqlite3`)), false);
  assert.equal(env.read("transitions"), "");
  const result = await env.run("deploy", migrationSettings);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`不迁移已移除频道 ${removedChannel} 的 1 项待发播报`));
  assert.match(result.stdout, /1 项待发播报可能已尝试发送/);
  assert.doesNotMatch(result.stdout + result.stderr, /private queued summary/);
  for (const [channel, pending] of [[channelA, "pending-a"], [channelB, "pending-b"]]) {
    const path = join(directory, `github-discord.${channel}.sqlite3`);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(readFeed(path), { repositories: ["sample/repo"], seen: ["seen-a", "seen-b"], pending: [pending] });
    assert.equal(readFileSync(path).includes("private queued summary"), channel === channelA);
  }
  const first = new DatabaseSync(join(directory, `github-discord.${channelA}.sqlite3`), { readOnly: true });
  try {
    assert.deepEqual({ ...first.prepare("SELECT content, attempt FROM pending_announcements").get() }, { content: "private queued summary", attempt: 2 });
  } finally {
    first.close();
  }
  assert.deepEqual(readFileSync(source), original);
  assert.deepEqual(readFeed(source).pending, ["pending-a", "pending-b", "pending-removed"]);
});

test("deployment isolates immediate and digest data from a shared production feed", async (context) => {
  const env = fixture(context);
  const directory = dirname(env.database[0]);
  const source = join(directory, "github-discord.sqlite3");
  const projectRepo = "sample/repo";
  const at = "2026-01-01T00:00:00Z";
  const start = Date.parse(at);
  const signal = new AbortController().signal;
  const subscriptions = { repos: [projectRepo], events: { push: null, issues: 60, pull_request: 120 } };
  const allChannels = [channelA, channelB, removedChannel];
  const legacySubscriptions = join(directory, "legacy-channels.json");
  writeFileSync(legacySubscriptions, JSON.stringify(Object.fromEntries(allChannels.map((channel) => [channel, subscriptions]))));
  const candidate = {
    ...validSettings,
    DISCORD_CHANNEL_REPOS: { [channelA]: subscriptions, [channelB]: subscriptions },
    DISCORD_ASK_CHANNELS: [removedChannel],
  };
  const snapshot = (events: ProjectEvent[] = []) => ({ fetchedAt: at, repositories: [{ repo: projectRepo, events }] });
  const marker = (channel: string) => `private-feed-payload-${channel}`;
  let now = start;
  for (const channelId of allChannels) {
    now = start;
    const subscription = projectChannels({
      STATE_PATH: source, DISCORD_CHANNEL_ID: channelId, DISCORD_CHANNEL_REPOS_FILE: legacySubscriptions,
    }).subscriptions.get(channelId)!;
    assert.equal(subscription.feedStatePath, source);
    let digestAttempts = 0;
    const feed = openProjectFeed({
      ...subscription, statePath: source, channelId, now: () => now,
      summarize: async () => `${marker(channelId)} immediate`,
      summarizeDigest: async () => digestAttempts++ === 0 ? null : `${marker(channelId)} attempted digest`,
      publish: async () => { throw new Error("delivery outcome unknown"); },
      onError() {},
    });
    try {
      await feed.tick(snapshot(), signal);
      const events: ProjectEvent["type"][] = ["PushEvent", "IssuesEvent", "IssuesEvent", "PullRequestEvent"];
      await feed.tick(snapshot(events.map((type, index) => ({
        id: `${channelId}-${index}`, type, at, action: "opened", title: marker(channelId), url: "https://github.com/sample/repo",
      }))), signal);
      now = start + 60_000;
      await feed.tick(snapshot(), signal);
      await feed.tick(snapshot(), signal);
    } finally {
      feed.close();
    }
  }

  const windowsFor = (db: DatabaseSync, channel: string) => db.prepare("SELECT * FROM digest_windows WHERE channel_id = ? ORDER BY id").all(channel);
  const eventsFor = (db: DatabaseSync, channel: string) => db.prepare(`
    SELECT e.* FROM digest_events e JOIN digest_windows w ON w.id = e.window_id WHERE w.channel_id = ? ORDER BY e.rowid
  `).all(channel);
  const expected = new Map(allChannels.map((channel) => {
    using db = new DatabaseSync(source, { readOnly: true });
    const [pending] = db.prepare("SELECT * FROM pending_announcements WHERE channel_id = ?").all(channel);
    return [channel, { pending, windows: windowsFor(db, channel), events: eventsFor(db, channel) }];
  }));
  const original = readFileSync(source);
  const result = await env.run("deploy", candidate);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(join(directory, `github-discord.${removedChannel}.sqlite3`)), false);
  assert.deepEqual(readFileSync(source), original);
  for (const channel of allChannels) assert.doesNotMatch(result.stdout + result.stderr, new RegExp(marker(channel)));
  const { subscriptions: feedChannels } = projectChannels({ STATE_PATH: source }, candidate.DISCORD_CHANNEL_REPOS, candidate.DISCORD_ASK_CHANNELS);
  for (const [channelId, subscription] of feedChannels) {
    assert.match(result.stdout, new RegExp(`频道 ${channelId} 的定时汇总保留 2 个窗口、3 条事件，跳过 4 个窗口、6 条事件`));
    const path = subscription.feedStatePath;
    const bytes = readFileSync(path);
    for (const channel of allChannels) assert.equal(bytes.includes(marker(channel)), channel === channelId);
    const { pending, windows, events } = expected.get(channelId)!;
    const attempted = windows.find(({ event_type }) => event_type === "IssuesEvent")!;
    const waiting = windows.find(({ event_type }) => event_type === "PullRequestEvent")!;
    assert.equal(pending.sending, 1);
    assert.ok(typeof pending.nonce === "string");
    assert.equal(attempted.sealed, 1);
    assert.equal(attempted.attempt, 1);
    assert.ok(typeof attempted.nonce === "string");
    assert.equal(waiting.due_at, start + 120_000);
    assert.equal(waiting.nonce, null);
    {
      using db = new DatabaseSync(path, { readOnly: true });
      assert.deepEqual(db.prepare("SELECT * FROM pending_announcements").all(), [pending]);
      assert.deepEqual(db.prepare("SELECT * FROM digest_windows ORDER BY id").all(), windows);
      assert.deepEqual(db.prepare("SELECT * FROM digest_events ORDER BY rowid").all(), events);
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check(digest_events)").all(), []);
    }

    const published: { content: string; nonce: string }[] = [];
    now = start + 119_999;
    const feed = openProjectFeed({
      ...subscription, statePath: path, channelId, now: () => now,
      summarize: async () => assert.fail("already attempted immediate announcement must reuse its summary"),
      summarizeDigest: async ({ events }) => {
        assert.deepEqual(events.map(({ event }) => event.title), [marker(channelId)]);
        return `${marker(channelId)} scheduled digest`;
      },
      publish: async (message) => { published.push(message); },
      onError: (kind, reason) => assert.fail(`${kind}: ${reason}`),
    });
    try {
      await feed.tick(snapshot(), signal);
      assert.deepEqual(published, [
        { content: pending.content, nonce: pending.nonce },
        { content: attempted.content, nonce: attempted.nonce },
      ]);
      now++;
      await feed.tick(snapshot(), signal);
      assert.equal(published.length, 3);
      assert.equal(published[2].content, `${marker(channelId)} scheduled digest`);
    } finally {
      feed.close();
    }
  }
});

test("the feed migration lists every channel-owned table in the production schema", (context) => {
  const path = join(tempDir(context), "feed.sqlite3");
  openProjectFeed({
    statePath: path, channelId: channelA, repos: [], summarize: async () => null, publish: async () => {}, onError() {},
  }).close();
  using db = new DatabaseSync(path, { readOnly: true });
  const tables = db.prepare(`
    SELECT s.name FROM sqlite_schema s WHERE s.type = 'table'
    AND EXISTS (
      SELECT 1 FROM pragma_table_xinfo(s.name) WHERE name = 'channel_id' COLLATE NOCASE AND hidden IN (0, 2, 3)
    ) ORDER BY s.name
  `).all();
  assert.deepEqual(tables.map(({ name }) => name), [...channelScopedFeedTables].sort());
});

test("migration refuses to publish a copy with an orphan digest event", async (context) => {
  const directory = tempDir(context);
  const settings = join(directory, "fake-config");
  const source = join(directory, "github-discord.sqlite3");
  writeFileSync(settings, JSON.stringify(migrationSettings));
  openProjectFeed({
    statePath: source, channelId: channelA, repos: [], summarize: async () => null, publish: async () => {}, onError() {},
  }).close();
  {
    using db = new DatabaseSync(source, { enableForeignKeyConstraints: false });
    db.exec("INSERT INTO digest_events (window_id, repo, event) VALUES (99, 'sample/repo', '{}')");
  }
  await assert.rejects(migrateFeed(settings, 0n, directory), /没有关联窗口的汇总事件/);
  assert.deepEqual(readdirSync(directory).sort(), ["fake-config", "github-discord.sqlite3"]);
});

test("migration retains baseline-only history, discards unroutable queues, and skips existing channel databases", async (context) => {
  for (const schema of ["base", "unrouted"] as const) {
    const directory = tempDir(context);
    const settings = join(directory, "fake-config");
    writeFileSync(settings, JSON.stringify(migrationSettings));
    const source = join(directory, "github-discord.sqlite3");
    seedSharedFeed(source, schema);
    const existing = join(directory, `github-discord.${channelA}.sqlite3`);
    writeFileSync(existing, "keep existing channel database");
    await migrateFeed(settings, 0n, directory);
    assert.equal(readFileSync(existing, "utf8"), "keep existing channel database");
    const newFeed = join(directory, `github-discord.${channelB}.sqlite3`);
    assert.deepEqual(readFeed(newFeed), { repositories: ["sample/repo"], seen: ["seen-a", "seen-b"], pending: [] });
    const db = new DatabaseSync(newFeed);
    try {
      assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name IN ('digest_windows', 'digest_events')").all(), []);
      db.exec("INSERT INTO seen VALUES ('newer')");
    } finally {
      db.close();
    }
    await migrateFeed(settings, 0n, directory);
    assert.deepEqual(readFeed(newFeed).seen, ["newer", "seen-a", "seen-b"]);
  }
});

test("deployment rolls back before publishing any copy of an unregistered channel table", async (context) => {
  const env = fixture(context);
  const directory = dirname(env.database[0]);
  const source = join(directory, "github-discord.sqlite3");
  seedSharedFeed(source, "queue");
  const payload = "private future queue payload";
  {
    using db = new DatabaseSync(source);
    db.exec("CREATE TABLE future_channel_queue (channel_id TEXT, payload TEXT)");
    db.prepare("INSERT INTO future_channel_queue VALUES (?, ?)").run(channelA, payload);
  }
  const original = readFileSync(source);
  // The link-failure fixture also records the first successful publication.
  env.mark("fail-second-migration-link", "yes");
  const result = await env.run("deploy", migrationSettings);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /共享播报库迁移失败/);
  assert.match(result.stdout, /已恢复原部署并通过健康检查/);
  const diagnostic = env.read("migration-error");
  assert.match(diagnostic, /未登记的频道归属表.*future_channel_queue.*更新迁移的频道表清单/);
  assert.ok(!(diagnostic + result.stdout + result.stderr).includes(payload));
  assert.equal(env.read("first-migration-link"), "");
  assert.equal(env.read("container-image"), oldId);
  assert.equal(existsSync(join(env.releases, "active")), false);
  assert.deepEqual(readdirSync(directory).filter((name) => name.startsWith("github-discord")), ["github-discord.sqlite3"]);
  assert.deepEqual(readFileSync(source), original);
});

for (const storage of ["STORED", "VIRTUAL"] as const) {
  test(`migration rejects an unregistered table with a ${storage} generated channel_id`, async (context) => {
    const directory = tempDir(context);
    const settings = join(directory, "fake-config");
    const source = join(directory, "github-discord.sqlite3");
    writeFileSync(settings, JSON.stringify(migrationSettings));
    seedSharedFeed(source, "base");
    {
      using db = new DatabaseSync(source);
      db.exec(`CREATE TABLE future_channel_queue (owner TEXT, channel_id TEXT GENERATED ALWAYS AS (owner) ${storage})`);
      db.prepare("INSERT INTO future_channel_queue (owner) VALUES (?)").run(channelA);
    }
    await assert.rejects(migrateFeed(settings, 0n, directory), /未登记的频道归属表.*future_channel_queue/);
    assert.deepEqual(readdirSync(directory).sort(), ["fake-config", "github-discord.sqlite3"]);
  });
}

test("migration ignores a hidden FTS5 channel_id column", async (context) => {
  const directory = tempDir(context);
  const settings = join(directory, "fake-config");
  const source = join(directory, "github-discord.sqlite3");
  writeFileSync(settings, JSON.stringify(migrationSettings));
  seedSharedFeed(source, "base");
  {
    using db = new DatabaseSync(source);
    db.exec("CREATE VIRTUAL TABLE channel_id USING fts5(body); INSERT INTO channel_id (body) VALUES ('feed history')");
    assert.equal(db.prepare("SELECT hidden FROM pragma_table_xinfo('channel_id') WHERE name = 'channel_id'").get()?.hidden, 1);
  }
  await migrateFeed(settings, 0n, directory);
  for (const channel of [channelA, channelB]) {
    using db = new DatabaseSync(join(directory, `github-discord.${channel}.sqlite3`), { readOnly: true });
    assert.equal(db.prepare("SELECT body FROM channel_id WHERE channel_id MATCH 'history'").get()?.body, "feed history");
  }
});

test("a staged copy with an unregistered channel table prevents all publication", async (context) => {
  const directory = tempDir(context);
  const settings = join(directory, "fake-config");
  writeFileSync(settings, JSON.stringify(migrationSettings));
  seedSharedFeed(join(directory, "github-discord.sqlite3"), "base");
  const unlink = fs.unlinkSync;
  const cleanup = context.mock.method(fs, "unlinkSync", (path: Parameters<typeof unlink>[0]) => {
    unlink(path);
    if (typeof path !== "string" || !path.endsWith("/filtered.sqlite3")) return;
    const secondCopy = join(dirname(path), `${channelB}.sqlite3`);
    if (!existsSync(secondCopy)) return;
    using db = new DatabaseSync(secondCopy);
    db.exec('CREATE TABLE "future queue" (CHANNEL_ID TEXT)');
  });
  const publish = context.mock.method(fs, "linkSync");
  syncBuiltinESMExports();
  try {
    await assert.rejects(migrateFeed(settings, 0n, directory), /未登记的频道归属表.*future queue/);
    assert.equal(publish.mock.callCount(), 0);
  } finally {
    cleanup.mock.restore();
    publish.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readdirSync(directory).sort(), ["fake-config", "github-discord.sqlite3"]);
});

test("a failed check of the second channel leaves both targets unpublished", async (context) => {
  const directory = tempDir(context);
  const settings = join(directory, "fake-config");
  const source = join(directory, "github-discord.sqlite3");
  writeFileSync(settings, JSON.stringify(migrationSettings));
  seedSharedFeed(source, "bad-second-copy");
  const publish = context.mock.method(fs, "linkSync");
  syncBuiltinESMExports();
  try {
    await assert.rejects(migrateFeed(settings, 0n, directory), /未通过 quick_check/);
    assert.equal(publish.mock.callCount(), 0);
  } finally {
    publish.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(readdirSync(directory).sort(), ["fake-config", "github-discord.sqlite3"]);
});

test("a second link failure withdraws the first before the deployment restores state", async (context) => {
  const env = fixture(context);
  const directory = dirname(env.database[0]);
  const source = join(directory, "github-discord.sqlite3");
  seedSharedFeed(source, "queue");
  const original = readFileSync(source);
  env.mark("fail-second-migration-link", "yes");
  const result = await env.run("deploy", migrationSettings);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(env.read("first-migration-link"), join(directory, `github-discord.${channelA}.sqlite3`));
  assert.equal(env.read("after-migration-link"), "withdrawn");
  assert.match(env.read("migration-error"), /已撤回本次发布的副本/);
  assert.match(result.stdout, /已恢复原部署并通过健康检查/);
  assert.equal(env.read("container-image"), oldId);
  assert.equal(env.read("local-id"), oldId);
  assert.deepEqual(readFileSync(source), original);
  assert.deepEqual(readdirSync(directory).filter((name) => name.startsWith("github-discord")), ["github-discord.sqlite3"]);
});

test("a target created during staging survives a rejected publish", async (context) => {
  const directory = tempDir(context);
  const settings = join(directory, "fake-config");
  const raced = join(directory, `github-discord.${channelB}.sqlite3`);
  writeFileSync(settings, JSON.stringify(migrationSettings));
  seedSharedFeed(join(directory, "github-discord.sqlite3"), "base");
  const mkdtemp = fs.mkdtempSync;
  const mkdir = context.mock.method(fs, "mkdtempSync", (prefix: string) => {
    const stage = mkdtemp(prefix);
    writeFileSync(raced, "file created by another process");
    return stage;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(migrateFeed(settings, 0n, directory), /目标库已存在/);
  } finally {
    mkdir.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(raced, "utf8"), "file created by another process");
  assert.equal(existsSync(join(directory, `github-discord.${channelA}.sqlite3`)), false);
  assert.ok(!readdirSync(directory).some((name) => name.startsWith(".feed-migration.")));
});

test("withdrawal preserves a target replaced with a different inode during publish", async (context) => {
  const directory = tempDir(context);
  const settings = join(directory, "fake-config");
  const first = join(directory, `github-discord.${channelA}.sqlite3`);
  writeFileSync(settings, JSON.stringify(migrationSettings));
  seedSharedFeed(join(directory, "github-discord.sqlite3"), "base");
  const link = fs.linkSync;
  const publisher = context.mock.method(fs, "linkSync", (source: string, target: string) => {
    if (target === first) {
      link(source, target);
      return;
    }
    rmSync(first);
    writeFileSync(first, "replacement inode from another process");
    throw Object.assign(new Error("fixture link failure"), { code: "EIO" });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(migrateFeed(settings, 0n, directory), /播报库发布失败/);
  } finally {
    publisher.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(readFileSync(first, "utf8"), "replacement inode from another process");
});

test("migration cleans empty sidecars created by opening a clean WAL database", async (context) => {
  const directory = tempDir(context);
  const settings = join(directory, "fake-config");
  const source = join(directory, "github-discord.sqlite3");
  writeFileSync(settings, JSON.stringify(migrationSettings));
  seedSharedFeed(source, "base");
  const db = new DatabaseSync(source);
  db.exec("PRAGMA journal_mode = WAL; INSERT INTO seen VALUES ('checkpointed');");
  db.close();
  for (const suffix of ["-wal", "-shm"]) assert.equal(existsSync(source + suffix), false);
  const original = readFileSync(source);
  await migrateFeed(settings, 0n, directory);
  for (const suffix of ["-wal", "-shm"]) assert.equal(existsSync(source + suffix), false);
  assert.deepEqual(readFileSync(source), original);
  assert.deepEqual(readFeed(join(directory, `github-discord.${channelA}.sqlite3`)).seen, ["checkpointed", "seen-a", "seen-b"]);
});

test("migration warns and preserves an empty WAL replaced before cleanup", async (context) => {
  const directory = tempDir(context);
  const settings = join(directory, "fake-config");
  const source = join(directory, "github-discord.sqlite3");
  const wal = `${source}-wal`;
  writeFileSync(settings, JSON.stringify(migrationSettings));
  seedSharedFeed(source, "base");
  const db = new DatabaseSync(source);
  db.exec("PRAGMA journal_mode = WAL; INSERT INTO seen VALUES ('checkpointed');");
  db.close();
  assert.equal(existsSync(wal), false);
  const lstat = fs.lstatSync;
  let walLookups = 0;
  const lookup = context.mock.method(fs, "lstatSync", (...args: Parameters<typeof lstat>) => {
    // The first lookup is before opening, the second after closing, and the third just before unlink.
    if (args[0] === wal && ++walLookups === 3) {
      renameSync(wal, `${wal}.observed`);
      writeFileSync(wal, "");
    }
    return lstat(...args);
  });
  const warning = context.mock.method(console, "warn", () => {});
  syncBuiltinESMExports();
  try {
    await migrateFeed(settings, 0n, directory);
  } finally {
    lookup.mock.restore();
    warning.mock.restore();
    syncBuiltinESMExports();
  }
  const replacement = lstat(wal, { bigint: true });
  const observed = lstat(`${wal}.observed`, { bigint: true });
  assert.equal(replacement.dev, observed.dev);
  assert.equal(replacement.size, observed.size);
  assert.notEqual(replacement.ino, observed.ino);
  assert.equal(warning.mock.callCount(), 1);
  assert.match(String(warning.mock.calls[0].arguments[0]), /WAL.*已跳过清理/);
});

test("migration reads uncheckpointed data without deleting an existing WAL or shm", async (context) => {
  const directory = tempDir(context);
  const settings = join(directory, "fake-config");
  const source = join(directory, "github-discord.sqlite3");
  writeFileSync(settings, JSON.stringify(migrationSettings));
  seedSharedFeed(source, "base");
  const writer = new DatabaseSync(source);
  try {
    writer.exec("PRAGMA journal_mode = WAL; INSERT INTO seen VALUES ('uncheckpointed');");
    const original = readFileSync(source);
    const wal = readFileSync(`${source}-wal`);
    await migrateFeed(settings, 0n, directory);
    assert.deepEqual(readFileSync(source), original);
    assert.deepEqual(readFileSync(`${source}-wal`), wal);
    assert.ok(existsSync(`${source}-shm`));
    assert.deepEqual(readFeed(join(directory, `github-discord.${channelA}.sqlite3`)).seen, ["seen-a", "seen-b", "uncheckpointed"]);
  } finally {
    writer.close();
  }
});

test("a failed quick_check aborts migration and automatically restores the original deployment", async (context) => {
  const env = fixture(context);
  const directory = dirname(env.database[0]);
  const source = join(directory, "github-discord.sqlite3");
  seedSharedFeed(source, "bad-check");
  const original = readFileSync(source);
  const result = await env.run("deploy", migrationSettings);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(env.read("migration-error"), /未通过 quick_check/);
  assert.match(result.stderr, /共享播报库迁移失败/);
  assert.match(result.stdout, /已恢复原部署并通过健康检查/);
  assert.equal(env.read("container-image"), oldId);
  assert.equal(env.read("local-id"), oldId);
  assert.equal(existsSync(join(env.releases, "active")), false);
  assert.deepEqual(readFileSync(source), original);
  assert.deepEqual(readdirSync(directory).filter((name) => name.startsWith("github-discord")), ["github-discord.sqlite3"]);
});

test("deployment accepts the stable readiness marker and manual rollback accepts the legacy log", async (context) => {
  const env = fixture(context);
  const deploy = await env.run();
  assert.equal(deploy.status, 0, deploy.stderr);
  assert.match(env.read("commands"), /git -C .*\npodman build --network=host/);
  assert.equal(env.read("local-id"), candidateId);
  assert.deepEqual(JSON.parse(readFileSync(env.files[0], "utf8")), validSettings);
  const previous = join(env.releases, env.pointer("previous"));
  assert.equal(readFileSync(join(previous, "tag"), "utf8").trim(), "v1.0.0");
  assert.match(env.pointer("current"), /^v1\.2\.3-/);
  for (const path of [env.releases, previous, join(env.releases, env.pointer("current"))]) assert.equal(statSync(path).mode & 0o777, 0o700);
  assert.equal(statSync(join(previous, "settings.json")).mode & 0o777, 0o600);
  for (const path of env.database) writeFileSync(path, "written by new deployment");
  const rollback = await env.run("rollback");
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.equal(env.read("local-id"), oldId);
  assert.match(env.pointer("previous"), /^v1\.2\.3-/);
  assert.match(env.pointer("current"), /^v1\.0\.0-/);
  for (const path of env.files) assert.equal(readFileSync(path, "utf8"), `old ${path.split("/").at(-1)}`);
  env.database.forEach((file, index) => assert.equal(readFileSync(file, "utf8"), `original data ${index}`));
});

test("deployment accepts the legacy readiness log from a candidate with the config checker", async (context) => {
  const env = fixture(context, false);
  env.mark("candidate-logs", "legacy");
  const result = await env.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(env.read("local-id"), candidateId);
});

test("deployment times out without either readiness log and restores the previous release", async (context) => {
  const env = fixture(context);
  env.mark("candidate-logs", "unrelated");
  const result = await env.run();
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /未在健康检查窗口内达到稳定就绪状态/);
  assert.match(result.stdout, /已恢复原部署并通过健康检查/);
  assert.equal(env.read("local-id"), oldId);
  assert.equal(existsSync(join(env.releases, "active")), false);
});

test("failed remote prechecks leave the release directory and services untouched", async (context) => {
  const env = fixture(context);
  env.mark("no-linger", "yes");
  let result = await env.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /linger/);
  assert.equal(existsSync(env.releases), false);
  env.unmark("no-linger");
  env.mark("unpublished", "yes");
  result = await env.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /稳定版/);
  assert.equal(existsSync(env.releases), false);
  assert.equal(env.read("transitions"), "");
  assert.equal(env.read("local-id"), oldId);
});

test("preflight rejects Podman log drivers without readback, and accepts k8s-file", async (context) => {
  const env = fixture(context);
  for (const driver of ["none", "passthrough"]) {
    env.mark("log-driver", driver);
    const result = await env.run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /日志驱动不支持回读/);
    assert.equal(existsSync(env.releases), false);
  }
  env.mark("log-driver", "k8s-file");
  const dry = await env.run("dry-run");
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(env.read("transitions"), "");
});

test("Podman log read failure is reported separately from missing readiness and triggers rollback", async (context) => {
  const env = fixture(context);
  env.mark("fail-logs", candidateId);
  const result = await env.run();
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /无法读取日志/);
  assert.doesNotMatch(result.stderr, /未在健康检查窗口/);
  assert.equal(env.read("container-image"), oldId);
});

test("preflight enforces live settings permissions and rejects shared-writable parents without sticky", async (context) => {
  const env = fixture(context);
  const parent = dirname(dirname(env.files[0]));
  chmodSync(env.files[0], 0o640);
  let result = await env.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /当前配置.*0600/);
  chmodSync(env.files[0], 0o600);
  env.mark("foreign-settings-owner", "yes");
  result = await env.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /当前配置.*0600/);
  env.unmark("foreign-settings-owner");
  for (const mode of [0o770, 0o707]) {
    chmodSync(parent, mode);
    result = await env.run();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /未设置 sticky/);
  }
  assert.equal(existsSync(env.releases), false);
  chmodSync(parent, 0o1770);
  result = await env.run("dry-run");
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("an incorrectly owned staged settings file is rejected before building", async (context) => {
  const env = fixture(context, false);
  env.mark("foreign-settings-owner", "yes");
  const result = await env.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /暂存配置.*0600/);
  assert.doesNotMatch(env.read("commands"), /podman build/);
  assert.deepEqual(readdirSync(env.releases), [".lock"]);
});

test("failed Git fetch and Podman build map to the documented preparation exit code", async (context) => {
  const env = fixture(context);
  for (const [marker, error] of [["fail-fetch", /无法拉取 Release tag/], ["fail-build", /候选镜像构建失败/]] as const) {
    env.mark(marker, "yes");
    const result = await env.run();
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, error);
    env.unmark(marker);
  }
  assert.deepEqual(readdirSync(env.releases), [".lock"]);
  assert.equal(env.read("transitions"), "");
});

test("disk checks reject low space before downtime and recheck before copying state", async (context) => {
  const env = fixture(context);
  env.mark("low-disk", "yes");
  let result = await env.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /状态复制空间不足/);
  assert.equal(existsSync(env.releases), false);
  assert.equal(env.read("transitions"), "");
  env.unmark("low-disk");
  env.mark("low-backup-disk", "yes");
  result = await env.run();
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /状态复制空间不足/);
  assert.equal(env.read("container-image"), oldId);
  env.database.forEach((file, index) => assert.equal(readFileSync(file, "utf8"), `original data ${index}`));
});

test("automatic rollback fits after backup at the exact disk-space preflight threshold", async (context) => {
  await Promise.all([false, true].map(async (separate) => {
    const env = fixture(context);
    if (separate) {
      mkdirSync(env.releases, { mode: 0o700 });
      env.mark("separate-backup-volume", "yes");
    }
    env.mark("tight-disk", "yes");
    env.mark("state-bytes", String(32 * 1024 * 1024));
    env.mark("unhealthy", candidateId);
    const result = await env.run();
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.match(result.stdout, /已恢复原部署并通过健康检查/);
    assert.equal(env.read("container-image"), oldId);
    assert.equal(env.read("local-id"), oldId);
    for (const file of env.files) assert.equal(readFileSync(file, "utf8"), `old ${file.split("/").at(-1)}`);
    env.database.forEach((file, index) => assert.equal(readFileSync(file, "utf8"), `original data ${index}`));
  }));
});

test("a low-space restore is refused before manual rollback stops the current service", async (context) => {
  const env = fixture(context);
  const deploy = await env.run();
  assert.equal(deploy.status, 0, deploy.stdout + deploy.stderr);
  const transitions = env.read("transitions");
  env.mark("separate-backup-volume", "yes");
  env.mark("low-restore-disk", "yes");
  const result = await env.run("rollback");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /状态复制空间不足/);
  assert.equal(env.read("transitions"), transitions);
  assert.equal(env.read("container-image"), candidateId);
});

test("dry run and validation failure never stop the Bot or publish a release record", async (context) => {
  const env = fixture(context);
  const invalid = await env.run("deploy", { ...validSettings, STATE_PATH: "/elsewhere/feed.sqlite3" });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /配置校验失败/);
  assert.match(invalid.stderr, /校验诊断：[^\n]*STATE_PATH/);
  const dry = await env.run("dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /已通过远程预检/);
  assert.equal(env.read("transitions"), "");
  assert.equal(env.read("local-id"), oldId);
  assert.deepEqual(readdirSync(env.releases), [".lock"]);
});

test("checkout mode is scoped and candidate validation only reports allowlisted diagnostics", async (context) => {
  const env = fixture(context);
  const longPath = `/app/${"x/".repeat(6396)}longtail`;
  assert.equal(longPath.length, 12_805);
  env.mark("fail-validation", [
    "ERR_INVALID_PACKAGE_CONFIG /app/package.json Permission denied",
    "EACCES DISCORD_MODEL_PROVIDER DISCORD_ASK_CHANNELS /app/prompts/ask-general.md",
    "OPENAI_API_KEY=ghp_fake_validation_token /state/ghp_fake_validation_token hidden-diagnostic-details",
    "/app/LocalFixtureCredential42 ERR_LOCAL_FIXTURE_SECRET",
    longPath,
  ].join("\n"));
  const result = await env.run("dry-run");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.equal(env.read("checkout-umask"), "022");
  assert.equal(env.read("validation-umask"), "077");
  assert.equal(env.read("validation-modes"), "700 600 600");
  const diagnostic = result.stderr.match(/^候选镜像校验诊断：(.+)$/m)?.[1];
  assert.deepEqual(diagnostic?.split("、").sort(), [
    "ERR_INVALID_PACKAGE_CONFIG", "EACCES", "Permission denied", "OPENAI_API_KEY", "DISCORD_MODEL_PROVIDER", "DISCORD_ASK_CHANNELS",
    "/app/package.json", "/app/prompts/ask-general.md", "（涉及 /app 下其他文件）", "（涉及 /state 下其他文件）",
  ].sort());
  assert.match(result.stderr, /候选镜像配置校验失败/);
  assert.doesNotMatch(result.stdout + result.stderr, /private-output-marker|fake-log\.invalid|private-url-path|ghp_fake_validation_token|hidden-diagnostic-details|LocalFixtureCredential42|ERR_LOCAL_FIXTURE_SECRET|longtail|(?:x\/){12}/);
  assert.equal(env.read("transitions"), "");
  assert.equal(env.read("local-id"), oldId);
  assert.deepEqual(readdirSync(env.releases), [".lock"]);
});

test("candidate validation scans a bounded prefix and strips ANSI from a long log line", { timeout: 60_000 }, async (context) => {
  const env = fixture(context);
  const colored = "\x1b[31mERR_INVALID_PACKAGE_CONFIG\x1b[0m \x1b[1m/app/package.json\x1b[0m Permission \x1b[33mdenied\x1b[0m";
  const oversized = `${colored} ${colored} ${"private-long-line".repeat(80_000)}\nENOSPC`;
  assert.ok(Buffer.byteLength(oversized) > 1024 * 1024);
  env.mark("fail-validation", oversized);
  const result = await env.run("dry-run");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /^候选镜像校验诊断：ERR_INVALID_PACKAGE_CONFIG、Permission denied、\/app\/package\.json$/m);
  assert.ok(!result.stderr.includes("\x1b"));
  assert.doesNotMatch(result.stdout + result.stderr, /private-long-line|ENOSPC/);
  assert.deepEqual(readdirSync(env.releases), [".lock"]);
});

test("candidate validation uses a fixed fallback for unmatched diagnostics", async (context) => {
  const env = fixture(context);
  env.mark("fail-validation", "ERR_INVALID_URL_SUFFIX xSyntaxError ZSTATE_PATH0 file:///app/package.json");
  const result = await env.run("dry-run");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /校验失败，未匹配到已知诊断，原始日志已在退出时删除/);
  assert.doesNotMatch(result.stderr, /候选镜像校验诊断|ERR_INVALID_URL|SyntaxError|STATE_PATH|\/app\/package\.json/);
  assert.deepEqual(readdirSync(env.releases), [".lock"]);
});

test("failed health restores settings, units, relay, image, and database sidecars", async (context) => {
  const env = fixture(context);
  env.mark("unhealthy", candidateId);
  const result = await env.run();
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout, /已恢复原部署并通过健康检查/);
  assert.equal(env.read("local-id"), oldId);
  assert.equal(env.read(bot), "active");
  assert.equal(env.read(egress), "active");
  assert.equal(existsSync(join(env.releases, "active")), false);
  for (const path of env.files) assert.equal(readFileSync(path, "utf8"), `old ${path.split("/").at(-1)}`);
  env.database.forEach((file, index) => assert.equal(readFileSync(file, "utf8"), `original data ${index}`));
});

test("automatic rollback still runs when the recovery log path is a directory", async (context) => {
  const env = fixture(context);
  env.mark("unhealthy", candidateId);
  env.mark("block-recovery-log", "yes");
  const result = await env.run();
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /无法写入恢复日志/);
  assert.equal(env.read("local-id"), oldId);
  assert.equal(env.read("container-image"), oldId);
  assert.equal(env.read(bot), "active");
  assert.equal(env.read(egress), "active");
  for (const path of env.files) assert.equal(readFileSync(path, "utf8"), `old ${path.split("/").at(-1)}`);
  env.database.forEach((file, index) => assert.equal(readFileSync(file, "utf8"), `original data ${index}`));
});

test("automatic rollback pins and restores the running image when :local has been removed", async (context) => {
  const env = fixture(context);
  env.unmark("local-id");
  env.mark("unhealthy", candidateId);
  const result = await env.run();
  assert.equal(result.status, 2, result.stdout + result.stderr);
  const record = env.read("pinned-images").split("\n").find((line) => line.startsWith(`${oldId} `))?.split(" ")[1];
  assert.ok(record);
  assert.equal(readFileSync(join(env.releases, record, "image-id"), "utf8").trim(), oldId);
  assert.equal(env.read("local-id"), oldId);
  assert.equal(env.read("container-image"), oldId);
  assert.match(result.stdout, /已恢复原部署并通过健康检查/);
});

test("preflight rejects drift between :local and the existing container before any changes", async (context) => {
  const env = fixture(context);
  env.mark("local-id", "3".repeat(64));
  const result = await env.run();
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /镜像漂移.*:local/);
  assert.equal(env.read("container-image"), oldId);
  assert.equal(env.read("local-id"), "3".repeat(64));
  assert.equal(env.read("transitions"), "");
  assert.equal(existsSync(env.releases), false);
  assert.doesNotMatch(env.read("commands"), /podman build|podman tag/);
});

test("failure partway through installation restores the live files before starting the Bot", async (context) => {
  const env = fixture(context);
  env.mark("fail-install", "yes");
  const result = await env.run();
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.equal(env.read("local-id"), oldId);
  assert.equal(env.read(bot), "active");
  assert.equal(env.read("transitions").match(/start discord-bot.service/g)?.length, 1);
  for (const path of env.files) assert.equal(readFileSync(path, "utf8"), `old ${path.split("/").at(-1)}`);
});

test("deployment and recovery both remove their temporary files when a unit rename fails twice", async (context) => {
  const env = fixture(context);
  env.mark("fail-install-always", "yes");
  const result = await env.run();
  assert.equal(result.status, 3, result.stdout + result.stderr);
  const attempts = env.read("failed-install-temps").trim().split("\n");
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0], attempts[1]);
  for (const path of attempts) assert.equal(existsSync(path), false, path);
  assert.match(result.stderr, /保留恢复记录/);
});

test("a failed recovery health check keeps its backup and reports a distinct exit code", async (context) => {
  const env = fixture(context);
  env.mark("unhealthy", "all");
  const result = await env.run();
  assert.equal(result.status, 3, result.stdout + result.stderr);
  const backup = result.stderr.match(/保留恢复记录：([^\n]+)/)?.[1];
  assert.ok(backup);
  assert.equal(readFileSync(join(backup, "state/feed.sqlite3-wal"), "utf8"), "original data 1");
  assert.equal(env.read("local-id"), oldId);
});

test("a failed first deploy removes its files, state and local image, then a fresh deploy can succeed", async (context) => {
  const env = fixture(context, false);
  env.mark("unhealthy", candidateId);
  const failed = await env.run();
  assert.equal(failed.status, 2, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /原 Bot 未运行/);
  assert.equal(env.read("local-id"), "");
  assert.equal(env.read(bot), "");
  assert.equal(env.read(egress), "");
  for (const path of [...env.files, ...env.database]) assert.equal(existsSync(path), false);
  env.unmark("unhealthy");
  const first = await env.run();
  assert.equal(first.status, 0, first.stderr);
  assert.equal(env.pointer("previous"), "-");
  assert.equal(env.read("local-id"), candidateId);
  const rollback = await env.run("rollback");
  assert.equal(rollback.status, 1);
  assert.match(rollback.stderr, /没有可手动恢复/);
});

test("failed pointer rename rolls back a healthy candidate without publishing it", async (context) => {
  const env = fixture(context);
  const oldRecord = "v1.0.0-20260101T000000Z.Abcdef";
  const oldPointers = `current ${oldRecord}\nprevious -\n`;
  mkdirSync(join(env.releases, oldRecord), { recursive: true, mode: 0o700 });
  writeFileSync(join(env.releases, oldRecord, "tag"), "v1.0.0\n");
  writeFileSync(join(env.releases, oldRecord, "image-id"), `${oldId}\n`);
  writeFileSync(join(env.releases, "active"), oldPointers);
  env.mark("fail-pointers", "yes");
  const result = await env.run();
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stdout, /已恢复原部署并通过健康检查/);
  assert.equal(env.read("container-image"), oldId);
  assert.equal(env.read("local-id"), oldId);
  assert.equal(readFileSync(join(env.releases, "active"), "utf8"), oldPointers);
  assert.ok(!readdirSync(env.releases).some((name) => name.startsWith(".stage.")));
  for (const path of env.files) assert.equal(readFileSync(path, "utf8"), `old ${path.split("/").at(-1)}`);
});

test("TERM after active is renamed reports a successful deployment", async (context) => {
  const env = fixture(context);
  env.mark("term-after-pointers", "yes");
  const result = await env.run();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /收到 TERM.*中断/);
  assert.match(result.stderr, /发布指针已经提交/);
  assert.match(env.pointer("current"), /^v1\.2\.3-/);
  assert.equal(env.read("local-id"), candidateId);
  assert.equal(env.read("container-image"), candidateId);
  assert.doesNotMatch(result.stderr, /开始恢复原部署/);
});

test("TERM after displacing manual rollback state restores it and cleans the stage only after recovery succeeds", async (context) => {
  await Promise.all([false, true].map(async (failRecovery) => {
    const env = fixture(context);
    const deploy = await env.run();
    assert.equal(deploy.status, 0, deploy.stdout + deploy.stderr);
    const pointers = readFileSync(join(env.releases, "active"), "utf8");
    env.database.forEach((path, index) => writeFileSync(path, `current data ${index}`));
    env.mark("term-after-displaced", "yes");
    if (failRecovery) env.mark("fail-logs", candidateId);
    const result = await env.run("rollback");
    assert.equal(result.status, failRecovery ? 3 : 2, result.stdout + result.stderr);
    assert.match(result.stderr, /收到 TERM.*中断/);
    const displaced = env.read("displaced-path");
    assert.ok(displaced);
    assert.equal(env.read("restored-displaced"), "yes");
    assert.equal(existsSync(dirname(displaced)), failRecovery);
    if (failRecovery) assert.match(result.stderr, /保留手工回滚的状态暂存/);
    assert.equal(readFileSync(join(env.releases, "active"), "utf8"), pointers);
    assert.equal(env.read("local-id"), candidateId);
    assert.equal(env.read("container-image"), candidateId);
    env.database.forEach((path, index) => assert.equal(readFileSync(path, "utf8"), `current data ${index}`));
  }));
});

test("manual rollback never uses or removes a stale stage with the old derived name", async (context) => {
  const env = fixture(context);
  const deploy = await env.run();
  assert.equal(deploy.status, 0, deploy.stdout + deploy.stderr);
  env.database.forEach((path, index) => writeFileSync(path, `current data ${index}`));

  env.mark("seed-stale-state-stage", "yes");
  env.mark("fail-state-mktemp", "yes");
  const refused = await env.run("rollback");
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  const stale = env.read("stale-state-stage");
  assert.ok(stale);
  assert.equal(readFileSync(join(stale, "displaced", "feed.sqlite3"), "utf8"), "unrelated state from an earlier run");
  env.database.forEach((path, index) => assert.equal(readFileSync(path, "utf8"), `current data ${index}`));

  env.unmark("fail-state-mktemp");
  const rollback = await env.run("rollback");
  assert.equal(rollback.status, 0, rollback.stdout + rollback.stderr);
  env.database.forEach((path, index) => assert.equal(readFileSync(path, "utf8"), `original data ${index}`));
  assert.equal(readFileSync(join(env.read("stale-state-stage"), "displaced", "feed.sqlite3"), "utf8"), "unrelated state from an earlier run");
  assert.equal(readFileSync(join(stale, "displaced", "feed.sqlite3"), "utf8"), "unrelated state from an earlier run");
});

test("HUP clears staged settings before the switch, and INT and TERM roll back during the switch", async (context) => {
  await Promise.all((["SIGHUP", "SIGINT", "SIGTERM"] as const).map(async (signal) => {
    const env = fixture(context);
    const switching = signal !== "SIGHUP";
    const hold = switching ? "hold-settings-rename" : "hold-build";
    env.mark(hold, "yes");
    const { child, result, waitForCheckpoint } = env.start("deploy", validSettings);
    let temporary: string;
    try {
      const checkpointPath = await waitForCheckpoint(switching ? "settings-temp" : "build-held");
      temporary = switching ? checkpointPath : join(checkpointPath, "settings.json");
      assert.equal(statSync(temporary).mode & 0o777, 0o600);
      assert.ok(child.pid);
      process.kill(-child.pid, signal);
    } finally {
      env.unmark(hold);
      await result;
    }
    const outcome = await result;
    assert.equal(outcome.status, switching ? 2 : 1, outcome.stdout + outcome.stderr);
    assert.match(outcome.stderr, new RegExp(`收到 ${signal.slice(3)}`));
    assert.equal(existsSync(temporary), false);
    assert.ok(!readdirSync(env.releases).some((name) => name.startsWith(".stage.")));
    assert.equal(env.read("container-image"), oldId);
    if (!switching) assert.equal(env.read("transitions"), "");
    for (const path of env.files) assert.equal(readFileSync(path, "utf8"), `old ${path.split("/").at(-1)}`);
    env.database.forEach((file, index) => assert.equal(readFileSync(file, "utf8"), `original data ${index}`));
  }));
});

test("concurrent deployments cannot enter the build while the lock is held", async (context) => {
  const env = fixture(context);
  env.mark("hold-build", "yes");
  const first = env.start("dry-run", validSettings);
  try {
    await first.waitForCheckpoint("build-held");
    const second = await env.run();
    assert.equal(second.status, 75, second.stderr);
    assert.match(second.stderr, /持有锁/);
    assert.equal(env.read("transitions"), "");
  } finally {
    env.unmark("hold-build");
    assert.equal((await first.result).status, 0);
  }
});