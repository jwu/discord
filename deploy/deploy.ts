import { spawn } from "node:child_process";
import { constants, closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const usage = `npm run deploy -- vX.Y.Z [--host HOST] [--remote-dir PATH] [--settings PATH] [--dry-run]
npm run deploy -- --rollback [--host HOST] [--remote-dir PATH]`;

export function parseDeployArgs(args: readonly string[]) {
  let tag = "";
  let host = "macmini-2012";
  let remoteDir = "/home/jwu/dev/jwu/discord";
  let settings = "./settings.json";
  let dryRun = false;
  let rollback = false;
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (seen.has(arg)) throw new Error("部署参数重复");
    seen.add(arg);
    switch (arg) {
      case "--host": case "--remote-dir": case "--settings": {
        const value = args[++index];
        if (!value || value.startsWith("--")) throw new Error(`${arg} 缺少参数值`);
        if (arg === "--host") host = value;
        if (arg === "--remote-dir") remoteDir = value;
        if (arg === "--settings") settings = value;
        break;
      }
      case "--dry-run": dryRun = true; break;
      case "--rollback": rollback = true; break;
      default:
        if (tag || !/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(arg)) throw new Error("请提供一个稳定版 tag（vX.Y.Z）或使用 --rollback");
        tag = arg;
    }
  }
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.@:[\]-]*$/.test(host) || /[\r\n]/.test(host)) throw new Error("SSH 主机名格式无效");
  if (!remoteDir.startsWith("/") || /[\x00-\x1f\x7f]/.test(remoteDir)) throw new Error("目标 checkout 必须使用绝对路径");
  if (rollback ? tag || dryRun || seen.has("--settings") : !tag) {
    throw new Error("请提供版本 tag，或单独使用 --rollback 恢复上一套部署");
  }
  return { tag, host, remoteDir, settings, dryRun, rollback };
}

export function openPrivateSettings(path: string) {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new Error("无法打开本机配置，请使用普通文件");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o7777) !== 0o600) {
      throw new Error("本机配置必须是当前用户拥有的 0600 普通文件");
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

type Runner = (args: string[], settingsFd: number | undefined) => Promise<number>;

const runSsh: Runner = (args, settingsFd) => new Promise((done, fail) => {
  const child = spawn("ssh", args, { stdio: [settingsFd ?? "ignore", "inherit", "inherit"] });
  child.on("error", () => fail(new Error("无法启动 SSH")));
  child.on("close", (code) => done(code ?? 1));
});

function shellQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export async function deploy(options: ReturnType<typeof parseDeployArgs>, run: Runner = runSsh) {
  const script = readFileSync(new URL("./deploy-remote.sh", import.meta.url), "utf8");
  const mode = options.rollback ? "rollback" : options.dryRun ? "dry-run" : "deploy";
  // The remote shell receives the script as an argument, leaving SSH stdin for the private file.
  const command = ["bash", "-c", script, "discord-bot-deploy", mode, options.remoteDir, options.tag].map(shellQuote).join(" ");
  const fd = options.rollback ? undefined : openPrivateSettings(resolve(options.settings));
  try {
    return await run(["-T", "-o", "StrictHostKeyChecking=yes", "-o", "BatchMode=yes", "--", options.host, command], fd);
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
  } else {
    try {
      process.exitCode = await deploy(parseDeployArgs(args));
    } catch (error) {
      console.error(error instanceof Error ? error.message : "部署命令失败");
      process.exitCode = 1;
    }
  }
}
