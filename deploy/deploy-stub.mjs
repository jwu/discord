import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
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
const property = args.find((arg) => arg.startsWith("--property="))?.split("=")[1];

appendFileSync(join(root, "commands"), `${command} ${args[0] ?? ""} ${args[1] ?? ""}\n`);

switch (command) {
  case "uname": output(args[0] === "-s" ? "Linux" : "x86_64"); break;
  case "id": output(process.getuid() || 1000); break;
  case "stat": {
    const stat = statSync(args.at(-1));
    const mode = (stat.mode & 0o7777).toString(8);
    output(args[1] === "%a" ? mode : `${stat.uid || 1000}:${mode}`);
    break;
  }
  case "mv": {
    // BSD mv has no -T flag. The fixture's rename destinations never name existing directories.
    if (read("fail-install") && args.at(-1).endsWith("/discord-bot-egress.service")) {
      remove("fail-install");
      process.exit(1);
    }
    const result = spawnSync("/bin/mv", args.map((arg) => arg === "-Tf" ? "-f" : arg).filter((arg) => arg !== "-T"), { stdio: "inherit" });
    process.exitCode = result.status ?? 1;
    break;
  }
  case "flock": {
    const lock = join(root, "stub-lock");
    if (existsSync(lock)) {
      try {
        process.kill(Number(read("stub-lock")), 0);
        process.exit(1);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
        remove("stub-lock");
      }
    }
    writeFileSync(lock, String(process.ppid), { flag: "wx" });
    break;
  }
  case "loginctl": output(read("no-linger") ? "no" : "yes"); break;
  case "node": break;
  case "gh":
    if (readFileSync(0).length) throw new Error("Preflight received configuration on stdin");
    output(read("unpublished") ? "false" : "true");
    break;
  case "git":
    if (args[2] === "rev-parse") output(args[1]);
    else if (args[2] === "remote") output("git@github.com:jwu/discord.git");
    else if (args[3] === "add") {
      mkdirSync(join(args[5], "deploy"), { recursive: true });
      for (const file of ["discord-bot.container", "discord-bot-egress.service", "egress-relay.mjs"]) {
        copyFileSync(join(repo, "deploy", file), join(args[5], "deploy", file));
      }
    } else if (args[3] === "remove") rmSync(args[5], { recursive: true });
    break;
  case "podman":
    switch (args[0]) {
      case "info": output("true"); break;
      case "build": {
        if (read("hold-build")) {
          write("build-held", "yes");
          while (read("hold-build")) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        }
        writeFileSync(args[args.indexOf("--iidfile") + 1], candidateId);
        write("built", "yes");
        break;
      }
      case "run": {
        const mounted = args[args.indexOf("-v") + 1].split(":")[0];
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
