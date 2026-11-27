import fs, { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { logReady } from "../bot_ready.ts";

const [, , command, ...args] = process.argv;
const root = process.env.STUB_ROOT;
const repo = process.env.STUB_REPO;
const state = join(process.env.HOME, ".local/share/discord-bot");
const releases = join(process.env.HOME, ".local/share/discord-bot-releases");
const image = "localhost/discord-project-bot:local";
const recordPrefix = "localhost/discord-project-bot:record-";
const bot = "discord-bot.service";
const oldId = "1".repeat(64);
const candidateId = "2".repeat(64);
const read = (name) => existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : "";
const write = (name, data) => writeFileSync(join(root, name), data);
const remove = (name) => rmSync(join(root, name), { force: true });
const output = (data) => console.log(data);
const notifyCheckpoint = (name, path) => writeSync(3, `${JSON.stringify([name, path])}\n`);
const property = args.find((arg) => arg.startsWith("--property="))?.split("=")[1];

appendFileSync(join(root, "commands"), `${command} ${args[0] ?? ""} ${args[1] ?? ""}\n`);

switch (command) {
  case "uname": output(args[0] === "-s" ? "Linux" : "x86_64"); break;
  case "id": output(process.getuid() || 1000); break;
  case "stat": {
    const path = args.at(-1);
    if (args[1] === "%d") {
      const backupVolume = read("separate-backup-volume") && (path === releases || path.startsWith(`${releases}/`));
      output(backupVolume ? "2" : "1");
      break;
    }
    const stat = statSync(path);
    const mode = (stat.mode & 0o7777).toString(8);
    const owner = args.at(-1).endsWith("/settings.json") && read("foreign-settings-owner") ? 65534 : stat.uid || 1000;
    output(args[1] === "%a" ? mode : `${owner}:${mode}`);
    break;
  }
  case "du": output(`${read("state-bytes") || 1024}\t${args.at(-1)}`); break;
  case "df": {
    const destination = args.at(-1);
    const low = read("low-disk") || (read("low-backup-disk") && destination.startsWith(`${releases}/`)) ||
      (read("low-restore-disk") && destination === join(state, ".."));
    let free = low ? 1024 : 50000000;
    if (read("tight-disk")) {
      const size = Number(read("state-bytes"));
      const bytesPerCopy = size + 16 * 1024 * 1024;
      const copied = existsSync(releases) && readdirSync(releases).some((name) => existsSync(join(releases, name, "state")));
      const shared = !read("separate-backup-volume");
      const backupVolume = destination === releases || destination.startsWith(`${releases}/`);
      free = (shared ? 2 * bytesPerCopy : bytesPerCopy) - (copied && (shared || backupVolume) ? size : 0);
    }
    output(`Avail\n${free}`);
    break;
  }
  case "mktemp": {
    const template = args.at(-1);
    if (template.endsWith("/.discord-state.XXXXXX") && read("fail-state-mktemp")) process.exit(1);
    const result = spawnSync("/usr/bin/mktemp", args, { encoding: "utf8" });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    process.exitCode = result.status ?? 1;
    if (result.status === 0 && template === join(releases, ".stage.XXXXXX") && read("seed-stale-state-stage")) {
      const suffix = result.stdout.trim().split(".").at(-1);
      const stale = join(state, "..", `.discord-state.${suffix}`);
      mkdirSync(join(stale, "displaced"), { recursive: true });
      writeFileSync(join(stale, "displaced", "feed.sqlite3"), "unrelated state from an earlier run");
      write("stale-state-stage", stale);
    }
    break;
  }
  case "mv": {
    // BSD mv has no -T flag. The fixture's rename destinations never name existing directories.
    if (args.at(-1).endsWith("/discord-bot-egress.service")) {
      if (read("fail-install-always")) {
        appendFileSync(join(root, "failed-install-temps"), `${args.at(-2)}\n`);
        process.exit(1);
      }
      if (read("fail-install")) {
        remove("fail-install");
        process.exit(1);
      }
    }
    if (read("fail-pointers") && args.at(-1) === join(releases, "active")) process.exit(42);
    if (read("hold-settings-rename") && args.at(-1).endsWith("/settings.json")) {
      notifyCheckpoint("settings-temp", args.at(-2));
      while (read("hold-settings-rename")) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const result = spawnSync("/bin/mv", args.map((arg) => arg === "-Tf" ? "-f" : arg).filter((arg) => arg !== "-T"), { stdio: "inherit" });
    if (result.status === 0) {
      if (read("term-after-pointers") && args.at(-1) === join(releases, "active")) process.kill(process.ppid, "SIGTERM");
      if (read("term-after-displaced") && args.at(-1).endsWith("/displaced")) {
        remove("term-after-displaced");
        write("displaced-path", args.at(-1));
        process.kill(process.ppid, "SIGTERM");
      }
      if (args.at(-2).endsWith("/displaced") && args.at(-1) === state) write("restored-displaced", "yes");
    }
    process.exitCode = result.status ?? 1;
    break;
  }
  case "flock": {
    const lock = join(root, "stub-lock");
    if (existsSync(lock)) {
      try {
        process.kill(Number(read("stub-lock")), 0);
        process.exit(Number(args[args.indexOf("-E") + 1]));
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        remove("stub-lock");
      }
    }
    writeFileSync(lock, String(process.ppid), { flag: "wx" });
    break;
  }
  case "loginctl": output(read("no-linger") ? "no" : "yes"); break;
  case "node": {
    if (args[0] === "--input-type=commonjs" && args[1] === "-") {
      const result = spawnSync(process.execPath, args, { stdio: "inherit" });
      process.exitCode = result.status ?? 1;
    }
    break;
  }
  case "gh":
    if (readFileSync(0).length) throw new Error("Preflight received configuration on stdin");
    output(read("unpublished") ? "false" : "true");
    break;
  case "git":
    if (args[2] === "fetch" && read("fail-fetch")) process.exit(128);
    if (args[2] === "rev-parse") output(args[1]);
    else if (args[2] === "remote") output("git@github.com:jwu/discord.git");
    else if (args[3] === "add") {
      write("checkout-umask", process.umask().toString(8).padStart(3, "0"));
      mkdirSync(join(args[5], "deploy"), { recursive: true });
      for (const file of ["discord-bot.container", "discord-bot-egress.service", "egress-relay.mjs"]) {
        copyFileSync(join(repo, "deploy", file), join(args[5], "deploy", file));
      }
      copyFileSync(join(repo, "migrate_feed.ts"), join(args[5], "migrate_feed.ts"));
    } else if (args[3] === "remove") rmSync(args[5], { recursive: true });
    break;
  case "podman":
    switch (args[0]) {
      case "info": output(args[2] === "{{.Host.LogDriver}}" ? read("log-driver") || "journald" : "true"); break;
      case "build": {
        if (read("fail-build")) process.exit(125);
        if (read("hold-build")) {
          notifyCheckpoint("build-held", join(args.at(-1), ".."));
          while (read("hold-build")) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
        writeFileSync(args[args.indexOf("--iidfile") + 1], candidateId);
        write("built", "yes");
        break;
      }
      case "run": {
        if (!args.includes("--log-driver=none")) throw new Error("Validation or migration enabled host logging");
        const mounted = args[args.indexOf("-v") + 1].split(":")[0];
        if (args.includes("/app/migrate_feed.ts")) {
          if (read(bot) || !args.includes(`${state}:/state:rw`)) throw new Error("Migration ran without stopping the Bot or mounting state");
          const { migrateFeed } = await import("../migrate_feed.ts");
          process.umask(0o077);
          const link = fs.linkSync;
          if (read("fail-second-migration-link")) {
            let links = 0;
            fs.linkSync = (source, target) => {
              if (++links === 2) throw Object.assign(new Error("fixture second link failure"), { code: "EIO" });
              link(source, target);
              write("first-migration-link", target);
            };
            syncBuiltinESMExports();
          }
          try {
            await migrateFeed(mounted, BigInt(args.at(-1)), state);
          } catch (error) {
            const first = read("first-migration-link");
            if (first) write("after-migration-link", existsSync(first) ? "present" : "withdrawn");
            write("migration-error", error.message);
            process.exitCode = 1;
          } finally {
            fs.linkSync = link;
            syncBuiltinESMExports();
          }
          break;
        }
        const stage = join(mounted, "..");
        write("validation-umask", process.umask().toString(8).padStart(3, "0"));
        write("validation-modes", [stage, mounted, join(stage, "validation.log")].map(path => (statSync(path).mode & 0o777).toString(8)).join(" "));
        if (read("fail-validation")) {
          output("private-output-marker https://fake-log.invalid/app/private-url-path");
          console.error("Error [ERR_INVALID_PACKAGE_CONFIG]: EACCES: Permission denied, open '/app/package.json'");
          console.error("OPENAI_API_KEY=ghp_fake_validation_token /state/ghp_fake_validation_token hidden-diagnostic-details");
          console.error("DISCORD_MODEL_PROVIDER 必须是有效的配置键");
          process.exitCode = 1;
          break;
        }
        const result = spawnSync(process.execPath, [join(repo, "check_settings.ts"), mounted], { stdio: "inherit" });
        process.exitCode = result.status ?? 1;
        break;
      }
      case "image": {
        const target = args.at(-1);
        if (args[1] === "exists") {
          process.exitCode = (target === image && read("local-id")) || target === oldId || (target === candidateId && read("built")) ? 0 : 1;
        } else if (args.includes("{{.Id}}")) output(target === image ? read("local-id") : target);
        else output("localhost/discord-project-bot:v1.0.0");
        break;
      }
      case "tag": {
        if (args[2] === image) write("local-id", args[1]);
        if (args[2].startsWith(recordPrefix)) {
          const name = args[2].slice(recordPrefix.length);
          appendFileSync(join(root, "pinned-images"), `${args[1]} ${name}\n`);
          if (args[1] === oldId && read("block-recovery-log")) mkdirSync(join(releases, name, "recovery.log"));
        }
        break;
      }
      case "untag": if (args[2] === image) remove("local-id"); break;
      case "container": {
        const id = read("container-image");
        if (!id) process.exitCode = 1;
        else if (args[1] === "inspect" && args.includes("{{.Image}}")) output(id);
        break;
      }
      case "inspect": output(read("invocation").padStart(64, "0")); break;
      case "logs": {
        if (args[1] !== read("invocation").padStart(64, "0")) process.exit(1);
        if (read("fail-logs") === read("local-id")) process.exit(125);
        const log = read("local-id") === candidateId ? read("candidate-logs") || "ready" : "legacy";
        if (log === "ready") logReady();
        else if (log === "legacy") output("已在服务器 123456789012345678 注册 /ask，播报及问答频道为 123456789012345679");
        else output("waiting for discord-project-bot ready");
        break;
      }
      default: throw new Error(`Unexpected podman operation ${args[0]}`);
    }
    break;
  case "systemctl": {
    const action = args[1];
    const unit = args.at(-1);
    if (action === "show") {
      if (property === "Version") output("255");
      if (property === "LoadState") {
        const path = unit === bot ? ".config/containers/systemd/discord-bot.container" : ".config/systemd/user/discord-bot-egress.service";
        output(existsSync(join(process.env.HOME, path)) ? "loaded" : "not-found");
      }
      if (property === "InvocationID") output(read("invocation"));
      if (property === "NRestarts") output(read("restarts") || "0");
    } else if (action === "is-active") {
      process.exitCode = read(unit) ? 0 : 3;
    } else if (action === "stop") {
      appendFileSync(join(root, "transitions"), `stop ${unit}\n`);
      remove(unit);
      if (unit === bot) remove("container-image");
    } else if (action === "daemon-reload") {
      appendFileSync(join(root, "transitions"), "daemon-reload\n");
    } else if (action === "reset-failed") {
      if (unit === bot) remove("restarts");
    } else if (action === "start" || action === "restart") {
      appendFileSync(join(root, "transitions"), `${action} ${unit}\n`);
      if (unit === bot && !read("local-id")) process.exit(1);
      write(unit, "active");
      if (unit === bot) {
        write("container-image", read("local-id"));
        write("invocation", (Number(read("invocation")) + 1).toString().padStart(32, "0"));
        const fail = read("unhealthy") === "all" || read("unhealthy") === read("local-id");
        write("restarts", fail ? "1" : "0");
        if (fail) {
          for (const suffix of ["", "-wal", "-shm"]) writeFileSync(join(state, `feed.sqlite3${suffix}`), "from failed release");
        }
      }
    } else throw new Error(`Unexpected systemctl operation ${action}`);
    break;
  }
  default: throw new Error(`Unexpected stub ${command}`);
}
