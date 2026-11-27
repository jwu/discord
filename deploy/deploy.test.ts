import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { checkSettings } from "../check_settings.ts";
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
  STATE_PATH: "/state/feed.sqlite3",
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
    [{ DISCORD_CHANNEL_REPOS: { [secret]: ["sample/repo"] } }, /DISCORD_CHANNEL_REPOS/],
  ] as const) {
    writeFileSync(path, JSON.stringify({ ...validSettings, ...changes }));
    await assert.rejects(checkSettings(path), (reason: Error) => error.test(reason.message) && !reason.message.includes(secret));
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
  for (const cmd of ["uname", "id", "stat", "mv", "flock", "loginctl", "node", "gh", "git", "podman", "systemctl"]) {
    writeFileSync(join(path, cmd), `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(dispatcher)} ${cmd} "$@"\n`, { mode: 0o700 });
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
  const run = (mode = "deploy", settings = validSettings) => new Promise<{ status: number | null; stdout: string; stderr: string }>((done, fail) => {
    const child = spawn("/bin/bash", [script, mode, checkout, mode === "rollback" ? "" : "v1.2.3"], {
      env: { ...process.env, HOME: home, PATH: `${path}:/usr/bin:/bin`, XDG_CONFIG_HOME: "", XDG_DATA_HOME: "", STUB_ROOT: root, STUB_REPO: repo },
    });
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
  const pointer = (key: string) => readFileSync(join(releases, "active"), "utf8").split("\n").find((line) => line.startsWith(`${key} `))!.split(" ")[1];
  return { releases, files, database, mark, read, unmark, run, pointer };
}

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

test("dry run and validation failure never stop the Bot or publish a release record", async (context) => {
  const env = fixture(context);
  const invalid = await env.run("deploy", { ...validSettings, STATE_PATH: "/elsewhere/feed.sqlite3" });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /配置校验失败/);
  const dry = await env.run("dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /已通过远程预检/);
  assert.equal(env.read("transitions"), "");
  assert.equal(env.read("local-id"), oldId);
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

test("concurrent deployments cannot enter the build while the lock is held", async (context) => {
  const env = fixture(context);
  env.mark("hold-build", "yes");
  const first = env.run("dry-run");
  try {
    for (let attempt = 0; attempt < 100 && !env.read("build-held"); attempt++) await sleep(25);
    assert.equal(env.read("build-held"), "yes");
    const second = await env.run();
    assert.equal(second.status, 75, second.stderr);
    assert.match(second.stderr, /持有锁/);
    assert.equal(env.read("transitions"), "");
  } finally {
    env.unmark("hold-build");
    assert.equal((await first).status, 0);
  }
});