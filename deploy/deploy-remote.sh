#!/usr/bin/env bash
set -euo pipefail
umask 077
# Keep preflight commands from consuming the configuration on SSH stdin.
exec 8<&0 </dev/null

mode=$1
checkout=$2
tag=$3
bot=discord-bot.service
egress=discord-bot-egress.service
bot_container=discord-project-bot
image=localhost/discord-project-bot
state_dir=$HOME/.local/share/discord-bot
releases=$HOME/.local/share/discord-bot-releases
config_dir=$HOME/.config
record_files=(settings.json discord-bot.container discord-bot-egress.service egress-relay.mjs)
live_files=(
  "$config_dir/discord-bot/settings.json"
  "$config_dir/containers/systemd/discord-bot.container"
  "$config_dir/systemd/user/discord-bot-egress.service"
  "$HOME/.local/lib/discord-bot/egress-relay.mjs"
)

fail() { printf '%s\n' "$*" >&2; exit 1; }

private_settings() {
  [[ -f "$1" && ! -L "$1" && $(stat -c '%u:%a' -- "$1") == "$uid:600" ]]
}

check_shared_dir() {
  local permissions
  permissions=$(stat -Lc '%a' -- "$1") || fail "无法读取目录权限：$1"
  (( (8#$permissions & 0022) == 0 || (8#$permissions & 01000) != 0 )) ||
    fail "拒绝使用组或其他用户可写且未设置 sticky 位的目录：$1"
}

check_dir() {
  local dir=$1
  if [[ -e "$dir" || -L "$dir" ]]; then
    [[ -d "$dir" && ! -L "$dir" && -O "$dir" && -r "$dir" && -w "$dir" && -x "$dir" ]] ||
      fail "目录不可由部署用户安全写入：$dir"
    check_shared_dir "$dir"
  fi
  if [[ "$dir" != "$HOME" ]]; then check_dir "${dir%/*}"; fi
}

check_state() {
  if [[ -d "$state_dir" ]]; then
    local unsafe
    unsafe=$(find "$state_dir" ! -type d ! -type f -print -quit) || return 1
    [[ -z "$unsafe" ]] || fail '状态目录只能包含普通文件和目录'
  fi
}

live_settings_is_private() {
  local path=${live_files[0]}
  check_dir "${path%/*}"
  if [[ -e "$path" || -L "$path" ]]; then
    private_settings "$path" || fail '当前配置必须是部署用户拥有的 0600 普通文件'
  fi
}

state_copy_bytes() {
  local size
  size=$(du -sb -- "$1") || fail "无法计算状态目录大小：$1"
  size=${size%%[[:space:]]*}
  [[ "$size" =~ ^[0-9]+$ ]] || fail '状态目录大小格式无效'
  printf '%s\n' "$((10#$size + 16 * 1024 * 1024))"
}

require_state_space() {
  local destination=$1 required=$2 available
  available=$(df -B1 --output=avail -- "$destination") || fail "无法查询文件系统可用空间：$destination"
  available=${available##*$'\n'}
  available=${available//[[:space:]]/}
  [[ "$available" =~ ^[0-9]+$ ]] || fail '文件系统空间统计格式无效'
  (( 10#$available >= required )) || fail "状态复制空间不足：$destination 可用 $available 字节，需要 $required 字节"
}

require_switch_space() {
  local backup_dir=$1 restore_source=${2:-} restore_dir=${state_dir%/*}
  local backup_bytes=0 restore_bytes=0 target_bytes backup_device restore_device
  if [[ -d "$state_dir" ]]; then
    backup_bytes=$(state_copy_bytes "$state_dir")
    restore_bytes=$backup_bytes
  fi
  if [[ -d "$restore_source" ]]; then
    target_bytes=$(state_copy_bytes "$restore_source")
    if (( target_bytes > restore_bytes )); then restore_bytes=$target_bytes; fi
  fi
  if (( backup_bytes == 0 )); then
    if (( restore_bytes > 0 )); then require_state_space "$restore_dir" "$restore_bytes"; fi
    return
  fi
  backup_device=$(stat -c '%d' -- "$backup_dir") || fail "无法识别备份文件系统：$backup_dir"
  restore_device=$(stat -c '%d' -- "$restore_dir") || fail "无法识别恢复文件系统：$restore_dir"
  if [[ "$backup_device" == "$restore_device" ]]; then
    require_state_space "$backup_dir" "$((backup_bytes + restore_bytes))"
  else
    require_state_space "$backup_dir" "$backup_bytes"
    require_state_space "$restore_dir" "$restore_bytes"
  fi
}

preflight() {
  local cmd arch rootless log_driver release_ready origin path backup_destination home_parent
  for cmd in uname id podman loginctl systemctl node git flock stat find mktemp date cat cp cmp du df install mkdir mv rm grep sleep; do
    command -v "$cmd" >/dev/null || fail "目标机缺少命令：$cmd"
  done
  if [[ "$mode" != rollback ]]; then command -v gh >/dev/null || fail '目标机缺少 gh'; fi
  [[ $(uname -s) == Linux ]] || fail '目标主机必须运行 Linux'
  arch=$(uname -m)
  case "$arch" in x86_64|aarch64) ;; *) fail "目标主机架构不受支持：$arch" ;; esac
  printf '目标机架构：%s\n' "$arch"
  uid=$(id -u)
  rootless=$(podman info --format '{{.Host.Security.Rootless}}') || fail '无法读取目标机 Podman 信息'
  [[ "$uid" != 0 && "$rootless" == true ]] || fail '请使用 rootless Podman 的部署用户'
  log_driver=$(podman info --format '{{.Host.LogDriver}}') || fail '无法查询 Podman 日志驱动'
  case "$log_driver" in
    journald|k8s-file) ;;
    *) fail "Podman 日志驱动不支持回读，需要 journald 或 k8s-file：$log_driver" ;;
  esac
  [[ $(loginctl show-user "$uid" --property=Linger --value) == yes ]] || fail '部署用户必须启用 systemd linger'
  systemctl --user show --property=Version --value >/dev/null || fail '无法连接用户级 systemd'
  node -e 'const fs = require("node:fs"); fs.accessSync("/usr/bin/node", fs.constants.X_OK)' >/dev/null 2>&1 ||
    fail '出口服务需要可执行的 /usr/bin/node'
  node --input-type=module -e '
    import { connect } from "node:net";
    await Promise.all([7890, 3425].map((port) => new Promise((resolve, reject) => {
      const socket = connect(port, "127.0.0.1");
      socket.setTimeout(3000, () => socket.destroy(new Error()));
      socket.on("error", reject);
      socket.on("connect", () => { socket.destroy(); resolve(); });
    })));
  ' >/dev/null 2>&1 || fail '代理 127.0.0.1:7890 或 Magpie 127.0.0.1:3425 不可连接'
  [[ ${XDG_CONFIG_HOME:-$config_dir} == "$config_dir" && ${XDG_DATA_HOME:-$HOME/.local/share} == "$HOME/.local/share" ]] ||
    fail '目标机必须使用 Quadlet 单元所依赖的默认 XDG 配置和数据目录'
  home_parent=$HOME
  while [[ "$home_parent" != / ]]; do
    home_parent=${home_parent%/*}
    home_parent=${home_parent:-/}
    check_shared_dir "$home_parent"
  done
  check_dir "$state_dir"
  check_dir "$releases"
  if [[ -d "$releases" && $(stat -c '%a' -- "$releases") != 700 ]]; then fail '发布记录目录必须是 0700'; fi
  live_settings_is_private
  for path in "${live_files[@]:1}"; do
    check_dir "${path%/*}"
    if [[ -e "$path" || -L "$path" ]]; then
      [[ -f "$path" && ! -L "$path" && -O "$path" && -r "$path" ]] || fail "部署文件不可安全读取：$path"
    fi
  done
  check_state
  if [[ -d "$state_dir" ]]; then
    backup_destination=$releases
    if [[ ! -d "$backup_destination" ]]; then backup_destination=${releases%/*}; fi
    require_switch_space "$backup_destination"
  fi
  read_live_image
  [[ -d "$checkout" && $(git -C "$checkout" rev-parse --show-toplevel) == "$(cd "$checkout" && pwd -P)" ]] ||
    fail '目标路径必须是 Git checkout 的根目录'
  if [[ "$mode" != rollback ]]; then
    [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail '只接受稳定版 tag（vX.Y.Z）'
    origin=$(git -C "$checkout" remote get-url origin)
    case "${origin%.git}" in
      git@github.com:jwu/discord|https://github.com/jwu/discord|ssh://git@github.com/jwu/discord) ;;
      *) fail '目标 checkout 的 origin 必须指向 GitHub 的 jwu/discord 仓库' ;;
    esac
    release_ready=$(gh release view "$tag" --repo jwu/discord --json isDraft,isPrerelease,publishedAt \
      --jq '(.isDraft == false and .isPrerelease == false and .publishedAt != null and .publishedAt != "")') || fail '无法核实 GitHub Release'
    [[ "$release_ready" == true ]] || fail '该 GitHub Release 尚未作为稳定版发布'
  fi
}

read_pointers() {
  current_name=-
  previous_name=-
  if [[ ! -e "$releases/active" ]]; then return; fi
  [[ -f "$releases/active" && ! -L "$releases/active" ]] || fail '发布指针必须是普通文件'
  local current_key previous_key name
  {
    read -r current_key current_name
    read -r previous_key previous_name
  } < "$releases/active" || fail '无法读取发布指针'
  [[ "$current_key" == current && "$previous_key" == previous ]] || fail '发布指针格式无效'
  for name in "$current_name" "$previous_name"; do
    if [[ "$name" == - ]]; then continue; fi
    [[ "$name" =~ ^(v[0-9]+\.[0-9]+\.[0-9]+|legacy|uninstalled)-[0-9]{8}T[0-9]{6}Z\.[a-zA-Z0-9]+$ &&
      -d "$releases/$name" && ! -L "$releases/$name" ]] || fail '发布指针引用的记录无效'
  done
}

summarize_validation_failure() {
  node --input-type=commonjs - "$1" 2>/dev/null <<'NODE'
const { closeSync, fstatSync, openSync, readSync } = require("node:fs");
const scanLimit = 256 * 1024;
const itemLimit = 20;
const literals = [
  "ERR_INVALID_PACKAGE_CONFIG", "ERR_MODULE_NOT_FOUND", "ERR_UNKNOWN_FILE_EXTENSION", "ERR_REQUIRE_ESM",
  "ERR_INVALID_URL", "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
  "EACCES", "EPERM", "ENOENT", "EISDIR", "ENOTDIR", "EROFS", "ENOSPC",
  "Permission denied", "Cannot find module", "SyntaxError", "TypeError",
  "Operation not permitted", "No such file or directory", "Read-only file system",
  // Keys named by check_settings.ts or readBotModelSettings().
  "DISCORD_BOT_TOKEN", "DISCORD_GUILD_ID", "DISCORD_CHANNEL_REPOS", "DISCORD_ASK_CHANNELS", "STATE_PATH", "DISCORD_ASK_STATE_PATH",
  "POLL_INTERVAL_SECONDS", "ANNOUNCEMENT_MAX_AGE_MINUTES", "DISCORD_MODEL_PROVIDER", "DISCORD_ASK_MODEL",
  "DISCORD_ANNOUNCE_MODEL", "DISCORD_DIGEST_MODEL", "OPENAI_API_KEY", "MAGPIE_BASE_URL",
  "GITHUB_FEEDBACK_REPO", "GITHUB_FEEDBACK_TOKEN",
];
const files = [
  "/app/package.json", "/app/package-lock.json", "/app/check_settings.ts", "/app/project_prompts.ts",
  "/app/prompts/ask.md", "/app/prompts/ask-general.md", "/app/prompts/announce.md", "/app/prompts/digest.md",
  "/app/prompts/release-summary.md", "/app/prompts/feedback.md",
  "/run/discord-bot/settings.json",
];
const directories = [
  ["/app/", "（涉及 /app 下其他文件）"],
  ["/run/discord-bot/", "（涉及 /run/discord-bot 下其他文件）"],
  ["/state/", "（涉及 /state 下其他文件）"],
];
const buffer = Buffer.alloc(scanLimit);
const fd = openSync(process.argv[2], "r");
let length = 0;
let truncated;
try {
  while (length < scanLimit) {
    const bytes = readSync(fd, buffer, length, scanLimit - length, null);
    if (bytes === 0) break;
    length += bytes;
  }
  truncated = fstatSync(fd).size > length;
} finally {
  closeSync(fd);
}
let log = buffer.toString("utf8", 0, length).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
// Do not treat the end of a truncated token as a token boundary.
if (truncated) {
  let end = log.length;
  while (end > 0 && !/\s/u.test(log[end - 1])) end--;
  log = log.slice(0, end);
}
const diagnostics = new Set();
for (const literal of literals) {
  const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "u").test(log)) diagnostics.add(literal);
}
// Only emit constants. Unknown path tokens provide directory context without their filenames.
for (const token of log.matchAll(/\S+/g)) {
  const path = token[0].replace(/^[\[('"`]+/, "");
  const directory = directories.find(([prefix]) => path.startsWith(prefix) && path.length > prefix.length);
  if (!directory) continue;
  const file = files.find((known) => path.startsWith(known) && /^(?::\d{1,10}(?::\d{1,10})?)?[\])'"`,.;:]{0,3}$/.test(path.slice(known.length)));
  diagnostics.add(file ?? directory[1]);
}
if (diagnostics.size) console.log(`候选镜像校验诊断：${[...diagnostics].slice(0, itemLimit).join("、")}`);
else console.log("校验失败，未匹配到已知诊断，原始日志已在退出时删除");
NODE
}

prepare_candidate() {
  local validation_log=$stage/validation.log
  cat <&8 8<&- > "$stage/settings.json"
  exec 8<&-
  check_dir "$stage"
  private_settings "$stage/settings.json" || fail '目标机暂存配置必须是部署用户拥有的 0600 普通文件'
  git -C "$checkout" fetch origin tag "$tag" || fail '无法拉取 Release tag'
  # COPY preserves checkout modes; only the build context needs the public source-file modes.
  (umask 022; git -C "$checkout" worktree add --detach "$worktree" "refs/tags/$tag") || fail '无法创建 Release worktree'
  HTTP_PROXY=http://127.0.0.1:7890 HTTPS_PROXY=http://127.0.0.1:7890 \
  http_proxy=http://127.0.0.1:7890 https_proxy=http://127.0.0.1:7890 \
    podman build --network=host --layers --iidfile "$stage/image-id" -f "$worktree/Containerfile" "$worktree" || fail '候选镜像构建失败'
  IFS= read -r candidate_id < "$stage/image-id" || [[ -n "$candidate_id" ]]
  [[ -n "$candidate_id" ]] || fail '候选镜像缺少镜像 ID'
  candidate_id=$(podman image inspect --format '{{.Id}}' "$candidate_id")
  # keep-id also warms up the rootless user namespace before the switch.
  if ! podman run --rm --network none --userns keep-id --read-only --log-driver=none --entrypoint node \
    -v "$stage/settings.json:/run/discord-bot/settings.json:ro" "$candidate_id" \
    /app/check_settings.ts /run/discord-bot/settings.json > "$validation_log" 2>&1; then
    summarize_validation_failure "$validation_log" >&2 || true
    fail '候选镜像配置校验失败'
  fi
}

new_record() {
  local record at
  at=$(date -u +%Y%m%dT%H%M%SZ) || return 1
  record=$(mktemp -d "$releases/$1-$at.XXXXXX") || return 1
  printf '%s\n' "$1" > "$record/tag" || return 1
  printf '%s\n' "$at" > "$record/recorded-at" || return 1
  printf '%s\n' "$record"
}

pin_image() {
  printf '%s\n' "$2" > "$1/image-id"
  podman tag "$2" "$image:record-${1##*/}"
}

local_image_id() {
  local status=0
  podman image exists "$image:local" || status=$?
  case "$status" in
    0) podman image inspect --format '{{.Id}}' "$image:local" ;;
    1) ;;
    *) return "$status" ;;
  esac
}

container_image_id() {
  local status=0
  podman container exists "$bot_container" || status=$?
  case "$status" in
    0) podman container inspect --format '{{.Image}}' "$bot_container" ;;
    1) ;;
    *) return "$status" ;;
  esac
}

read_live_image() {
  local tagged_id container_id
  tagged_id=$(local_image_id) || fail '无法读取 :local 的镜像 ID'
  container_id=$(container_image_id) || fail '无法读取现有 Bot 容器的镜像 ID'
  if [[ -n "$container_id" && -n "$tagged_id" && "${container_id#sha256:}" != "${tagged_id#sha256:}" ]]; then
    fail "检测到镜像漂移：现有 Bot 容器使用 ${container_id}，:local 指向 ${tagged_id}。请核对并修正 :local 后重试。"
  fi
  live_id=${container_id:-$tagged_id}
}

capture_live() {
  local live_tag index recorded_id=
  if [[ "$current_name" != - ]]; then recorded_id=$(< "$releases/$current_name/image-id"); fi
  if [[ -z "$live_id" ]]; then
    live_tag=uninstalled
  elif [[ "${recorded_id#sha256:}" == "${live_id#sha256:}" ]]; then
    live_tag=$(< "$releases/$current_name/tag")
  else
    live_tag=$(podman image inspect --format '{{range .RepoTags}}{{println .}}{{end}}' "$live_id" |
      grep -E '^localhost/discord-project-bot:v[0-9]+\.[0-9]+\.[0-9]+$' || true)
    live_tag=${live_tag%%$'\n'*}
    live_tag=${live_tag##*:}
    live_tag=${live_tag:-legacy}
  fi
  before=$(new_record "$live_tag")
  if [[ -n "$live_id" ]]; then pin_image "$before" "$live_id"; fi
  for index in "${!record_files[@]}"; do
    if [[ -f ${live_files[index]} ]]; then install -m 0600 -- "${live_files[index]}" "$before/${record_files[index]}"; fi
  done
  was_bot_active=false
  was_egress_active=false
  if systemctl --user is-active --quiet "$bot"; then was_bot_active=true; fi
  if systemctl --user is-active --quiet "$egress"; then was_egress_active=true; fi
}

complete_record() {
  local file
  for file in image-id "${record_files[@]}"; do
    [[ -f "$1/$file" && ! -L "$1/$file" ]] || return 1
  done
  private_settings "$1/settings.json"
}

stop_unit() {
  local load_state
  load_state=$(systemctl --user show --property=LoadState --value "$1") || [[ "$load_state" == not-found ]]
  if [[ "$load_state" != not-found ]]; then systemctl --user stop "$1"; fi
}

apply_files() {
  local record=$1 index dest dir permissions
  for index in "${!record_files[@]}"; do
    dest=${live_files[index]}
    if [[ -f "$record/${record_files[index]}" ]]; then
      dir=${dest%/*}
      if [[ ! -d "$dir" ]]; then mkdir -p -m 0700 -- "$dir"; fi
      check_dir "$dir"
      install_temp=$(mktemp "$dir/.discord-deploy.XXXXXX")
      permissions=0644
      if [[ "$index" == 0 ]]; then permissions=0600; fi
      if ! install -m "$permissions" -- "$record/${record_files[index]}" "$install_temp" || ! mv -Tf -- "$install_temp" "$dest"; then
        remove_install_temp
        return 1
      fi
      install_temp=
    else
      rm -f -- "$dest"
    fi
  done
  systemctl --user daemon-reload
}

restore_state() {
  local record=$1 state_stage=${2:-} moved=false bytes
  if [[ ! -d "$record/state" && ! -d "$state_dir" ]]; then return; fi
  if [[ -d "$record/state" ]]; then
    bytes=$(state_copy_bytes "$record/state")
    require_state_space "${state_dir%/*}" "$bytes"
  fi
  # Keep the displaced directory during manual rollback until the new active record is committed.
  if [[ -z "$state_stage" ]]; then
    state_stage=$(mktemp -d "${state_dir%/*}/.discord-state.XXXXXX")
  fi
  if [[ -d "$record/state" ]]; then cp -a -- "$record/state" "$state_stage/restored"; fi
  if [[ -d "$state_dir" ]]; then
    mv -T -- "$state_dir" "$state_stage/displaced"
    moved=true
  fi
  if [[ -d "$state_stage/restored" ]] && ! mv -T -- "$state_stage/restored" "$state_dir"; then
    if "$moved"; then mv -T -- "$state_stage/displaced" "$state_dir"; fi
    fail "无法恢复状态目录，临时副本保留在 $state_stage"
  fi
  if [[ -z ${2:-} ]]; then rm -rf -- "$state_stage"; fi
}

restore_previous_state() {
  if [[ "$mode" == rollback && -n ${manual_state_stage:-} && -d "$manual_state_stage/displaced" ]]; then
    if [[ -d "$state_dir" ]]; then mv -T -- "$state_dir" "$manual_state_stage/interrupted"; fi
    mv -T -- "$manual_state_stage/displaced" "$state_dir"
  elif [[ "$mode" != rollback || ! -d "$before/state" || ! -d "$state_dir" ]]; then
    restore_state "$before"
  fi
}

reset_start_limit() {
  # systemd may not have loaded an inactive unit on a fresh installation.
  systemctl --user reset-failed "$1" 2>/dev/null || true
}

healthy_start() {
  local invocation current restarts container check steady=0 log_status
  reset_start_limit "$bot"
  systemctl --user start "$bot"
  invocation=$(systemctl --user show --property=InvocationID --value "$bot")
  [[ "$invocation" =~ ^[0-9a-f]{32}$ && "$invocation" != 00000000000000000000000000000000 ]] ||
    fail '无法取得本次 Bot 启动的 systemd ID'
  container=$(podman inspect --type container --format '{{.Id}}' "$bot_container")
  [[ "$container" =~ ^[0-9a-f]{64}$ ]] || fail '无法取得本次启动的 Bot 容器 ID'
  for ((check = 0; check <= 60; check++)); do
    current=$(systemctl --user show --property=InvocationID --value "$bot")
    restarts=$(systemctl --user show --property=NRestarts --value "$bot")
    [[ "$current" == "$invocation" && "$restarts" == 0 ]] || fail 'Bot 在健康检查期间发生重启'
    systemctl --user is-active --quiet "$bot" || fail 'Bot 在健康检查期间停止'
    systemctl --user is-active --quiet "$egress" || fail '出口服务在健康检查期间停止'
    if ((steady > 0)) || podman logs "$container" 2>/dev/null |
      grep -Ex 'discord-project-bot ready|已在服务器 [0-9]{17,20} 注册 /ask，播报及问答频道为 [0-9]{17,20}(, [0-9]{17,20})*' >/dev/null; then
      steady=$((steady + 1))
      if ((steady == 6)); then return 0; fi
    else
      log_status=("${PIPESTATUS[@]}")
      [[ ${log_status[0]} == 0 && ${log_status[1]} == 1 ]] || fail '无法读取日志：无法获取本次 Bot 容器的日志'
    fi
    if ((check < 60)); then sleep 2; fi
  done
  fail 'Bot 未在健康检查窗口内达到稳定就绪状态'
}

recover() {
  stop_unit "$bot"
  if "$installing"; then
    if "$egress_changed"; then stop_unit "$egress"; fi
    restore_previous_state
    apply_files "$before"
  fi
  if [[ -n "$live_id" ]]; then
    podman tag "$live_id" "$image:local"
  elif "$installing"; then
    local failed_id
    failed_id=$(local_image_id)
    if [[ -n "$failed_id" ]]; then podman untag "$failed_id" "$image:local"; fi
  fi
  if "$was_egress_active" && ! systemctl --user is-active --quiet "$egress"; then
    reset_start_limit "$egress"
    systemctl --user start "$egress"
  fi
  if "$was_bot_active"; then
    healthy_start
    printf '已恢复原部署并通过健康检查。\n' || true
  else
    printf '已恢复切换前的文件、镜像和状态。原 Bot 未运行，服务保持停止。\n' || true
  fi
}

remove_install_temp() {
  if [[ -n ${install_temp:-} ]]; then rm -f -- "$install_temp" || true; fi
  install_temp=
}

run_recovery() (
  set -e
  recover
)

cleanup() {
  local status=$? recovery_status=0
  trap - EXIT
  trap '' HUP INT TERM PIPE
  set +e
  exec 8<&-
  if ((status != 0)); then status=1; fi
  remove_install_temp
  if ((status != 0)) && "$switching"; then
    if grep -Fx "current ${candidate##*/}" "$releases/active" >/dev/null 2>&1; then
      printf '发布指针已经提交，部署已生效。\n' >&2
      status=0
    else
      printf '切换或健康检查失败，开始恢复原部署。\n' >&2
      local recovery_log=$before/recovery.log
      # Open the log separately so an open failure cannot skip recovery.
      if [[ ! -L "$recovery_log" && ( ! -e "$recovery_log" || -f "$recovery_log" ) ]] && { exec 7> "$recovery_log"; } 2>/dev/null; then
        run_recovery >&7 2>&1
        recovery_status=$?
        exec 7>&-
        cat "$recovery_log"
      else
        printf '无法写入恢复日志，继续回滚。\n' >&2
        (exec 1>&2 || true; run_recovery)
        recovery_status=$?
      fi
      if ((recovery_status == 0)); then
        status=2
      else
        printf '原部署恢复或健康检查失败。保留恢复记录：%s\n' "$before" >&2
        if [[ -d ${manual_state_stage:-} ]]; then printf '保留手工回滚的状态暂存：%s\n' "$manual_state_stage" >&2; fi
        status=3
      fi
    fi
  fi
  if ((status == 0 || status == 2)) && [[ -n ${manual_state_stage:-} ]]; then
    rm -rf -- "$manual_state_stage"
  fi
  if [[ -d "$worktree" ]]; then
    git -C "$checkout" worktree remove --force "$worktree" || printf '请检查未能移除的临时 worktree：%s\n' "$worktree" >&2
  fi
  if [[ -n "$stage" ]]; then rm -rf -- "$stage"; fi
  exit "$status"
}

stage=
worktree=
switching=false
installing=false
trap cleanup EXIT
trap 'fail "收到 HUP，部署中断"' HUP
trap 'fail "收到 INT，部署中断"' INT
trap 'fail "收到 TERM，部署中断"' TERM
case "$mode" in deploy|dry-run|rollback) ;; *) fail '未知部署模式' ;; esac
preflight 8<&-
mkdir -p -m 0700 -- "$releases" 8<&-
{ exec 9>> "$releases/.lock"; } 8<&-
flock -n -E 75 9 8<&- || {
  if (( $? != 75 )); then fail '无法获取部署锁'; fi
  trap - EXIT
  printf '已有部署或回滚操作持有锁\n' >&2
  exit 75
}
read_pointers 8<&-
stage=$(mktemp -d "$releases/.stage.XXXXXX" 8<&-)
worktree=$stage/worktree

if [[ "$mode" == rollback ]]; then
  exec 8<&-
  [[ "$previous_name" != - ]] || fail '没有可手动恢复的上一套部署'
  target=$releases/$previous_name
  complete_record "$target" || fail '上一套发布记录不完整'
  require_switch_space "$releases" "$target/state"
  tag=$(< "$target/tag")
  candidate_id=$(< "$target/image-id")
  podman image exists "$candidate_id" || fail '上一套部署的镜像不可用'
else
  prepare_candidate
  if [[ "$mode" == dry-run ]]; then
    printf '%s 已通过远程预检、原生构建和配置校验。\n' "$tag"
    exit 0
  fi
fi

# Recheck under the lock before capturing the live release.
read_live_image
live_settings_is_private
candidate=$(new_record "$tag")
if [[ "$mode" == rollback ]]; then
  for file in "${record_files[@]}"; do install -m 0600 -- "$target/$file" "$candidate/$file"; done
else
  install -m 0600 -- "$stage/settings.json" "$candidate/settings.json"
  rm -f -- "$stage/settings.json"
  for file in "${record_files[@]:1}"; do install -m 0600 -- "$worktree/deploy/$file" "$candidate/$file"; done
fi
private_settings "$candidate/settings.json" || fail '候选发布记录中的配置权限无效'
pin_image "$candidate" "$candidate_id"
capture_live

next_previous=-
if complete_record "$before"; then next_previous=${before##*/}; fi
egress_changed=true
if "$was_egress_active" && cmp -s "$before/discord-bot-egress.service" "$candidate/discord-bot-egress.service" &&
  cmp -s "$before/egress-relay.mjs" "$candidate/egress-relay.mjs"; then
  egress_changed=false
fi

switching=true
stop_unit "$bot"
check_state
if [[ "$mode" == rollback ]]; then
  require_switch_space "$before" "$target/state"
else
  require_switch_space "$before"
fi
if [[ -d "$state_dir" ]]; then cp -a -- "$state_dir" "$before/state"; fi
if [[ "$mode" == rollback && ( -d "$state_dir" || -d "$target/state" ) ]]; then
  manual_state_stage=$(mktemp -d "${state_dir%/*}/.discord-state.XXXXXX")
fi
installing=true
if [[ "$mode" == rollback ]]; then restore_state "$target" "${manual_state_stage:-}"; fi
if [[ ! -d "$state_dir" ]]; then mkdir -p -m 0700 -- "$state_dir"; fi
if [[ "$mode" == deploy && -f "$worktree/migrate_feed.ts" ]]; then
  rollback_bytes=0
  if [[ -d "$before/state" ]]; then rollback_bytes=$(state_copy_bytes "$before/state"); fi
  podman run --rm --network none --userns keep-id --read-only --log-driver=none --entrypoint node \
    -v "$candidate/settings.json:/run/discord-bot/settings.json:ro" -v "$state_dir:/state:rw" "$candidate_id" \
    /app/migrate_feed.ts /run/discord-bot/settings.json "$rollback_bytes" || fail '共享播报库迁移失败'
fi
apply_files "$candidate"
podman tag "$candidate_id" "$image:local"
if "$egress_changed"; then
  reset_start_limit "$egress"
  systemctl --user restart "$egress"
fi
healthy_start
if [[ "$mode" == deploy ]]; then podman tag "$candidate_id" "$image:$tag"; fi

# Both pointers change in one rename, after the candidate is healthy.
pointers=$stage/active
printf 'current %s\nprevious %s\n' "${candidate##*/}" "$next_previous" > "$pointers"
mv -Tf -- "$pointers" "$releases/active"
printf '%s 已生效并通过健康检查。发布记录：%s\n' "$tag" "$candidate"
