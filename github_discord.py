import argparse
from contextlib import closing
import hashlib
from http.client import HTTPException
import json
import logging
import os
import re
import sqlite3
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen


GITHUB_API = "https://api.github.com"
DISCORD_API = "https://discord.com/api/v10"


def request_json(url, headers, body=None):
    headers = {"User-Agent": "github-discord-feed", **headers}
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    with urlopen(Request(url, data=body, headers=headers), timeout=20) as response:
        return json.load(response)


def github_json(path, token):
    headers = {"Accept": "application/vnd.github+json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return request_json(f"{GITHUB_API}{path}", headers)


def event_embed(repo, event, github_token):
    payload = event["payload"]
    action = payload.get("action")
    base = f"https://github.com/{repo}"
    url = base
    event_type = event["type"]

    if event_type == "PushEvent":
        ref = payload["ref"].removeprefix("refs/heads/").removeprefix("refs/tags/")
        before = payload["before"]
        head = payload["head"]
        title = f"Push · {ref}"
        if head.strip("0") and before.strip("0"):
            url = f"{base}/compare/{before}...{head}"
        elif head.strip("0"):
            url = f"{base}/commit/{head}"
    elif event_type == "PullRequestEvent" and action in {"opened", "reopened", "closed"}:
        pr = payload["pull_request"]
        number = payload.get("number") or pr["number"]
        # The Events API can omit the title and merge status.
        if "title" not in pr or (action == "closed" and "merged" not in pr):
            try:
                pr = github_json(f"/repos/{repo}/pulls/{number}", github_token)
            except HTTPError as error:
                if error.code not in {404, 410}:
                    raise
        if action == "closed" and pr.get("merged"):
            action = "merged"
        title = f"PR {action} · #{number} {pr.get('title', '')}".rstrip()
        url = f"{base}/pull/{number}"
    elif event_type == "IssuesEvent" and action in {"opened", "reopened", "closed"}:
        issue = payload["issue"]
        title = f"Issue {action} · #{issue['number']} {issue['title']}"
        url = f"{base}/issues/{issue['number']}"
    elif event_type == "ReleaseEvent" and action in {"published", "released", "prereleased"}:
        release = payload["release"]
        tag = release["tag_name"]
        title = f"Release · {tag}"
        url = f"{base}/releases/tag/{quote(tag, safe='')}"
    else:
        return None

    return {
        "title": title[:256],
        "url": url,
        "footer": {"text": f"{repo} · {event['actor']['login']}"},
        "timestamp": event["created_at"],
    }


def send_event(channel, token, event_id, embed):
    nonce = hashlib.sha256(f"{channel}/{event_id}".encode()).hexdigest()[:24]
    request_json(
        f"{DISCORD_API}/channels/{channel}/messages",
        {"Authorization": f"Bot {token}"},
        {
            "embeds": [embed],
            "allowed_mentions": {"parse": []},
            "nonce": nonce,
            "enforce_nonce": True,
        },
    )


def poll_repo(db, repo, github_token, channel, discord_token):
    events = github_json(f"/repos/{repo}/events?per_page=100", github_token)
    initialized = db.execute("SELECT 1 FROM repositories WHERE name = ?", (repo,)).fetchone()
    if not initialized:
        with db:
            db.execute("INSERT INTO repositories VALUES (?)", (repo,))
            db.executemany("INSERT OR IGNORE INTO seen VALUES (?)", ((event["id"],) for event in events))
        logging.info("%s 已记录 %d 条初始事件", repo, len(events))
        return

    for event in reversed(events):
        event_id = event["id"]
        if db.execute("SELECT 1 FROM seen WHERE id = ?", (event_id,)).fetchone():
            continue
        embed = event_embed(repo, event, github_token)
        if embed:
            send_event(channel, discord_token, event_id, embed)
            logging.info("%s 已播报 %s", repo, event["type"])
        with db:
            db.execute("INSERT INTO seen VALUES (?)", (event_id,))


def main():
    parser = argparse.ArgumentParser(description="把 GitHub 仓库动态推送到 Discord")
    parser.add_argument("--once", action="store_true", help="轮询一次后退出")
    args = parser.parse_args()
    repos = list(dict.fromkeys(repo.strip().lower() for repo in os.getenv("GITHUB_REPOS", "").split(",")))
    channel = os.getenv("DISCORD_CHANNEL_ID", "").strip()
    discord_token = os.getenv("DISCORD_BOT_TOKEN", "").strip()
    github_token = os.getenv("GITHUB_TOKEN", "").strip()
    state_path = os.getenv("STATE_PATH") or "github-discord.sqlite3"
    if not all(re.fullmatch(r"[a-z0-9-]+/[a-z0-9_.-]+", repo) for repo in repos):
        parser.error("GITHUB_REPOS 必须是逗号分隔的 owner/repo 列表")
    if not re.fullmatch(r"[0-9]+", channel) or not discord_token:
        parser.error("请设置 DISCORD_CHANNEL_ID 和 DISCORD_BOT_TOKEN")
    try:
        interval = int(os.getenv("POLL_INTERVAL_SECONDS", "300"))
    except ValueError:
        parser.error("POLL_INTERVAL_SECONDS 必须是整数")
    if interval < 60:
        parser.error("POLL_INTERVAL_SECONDS 至少为 60")

    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    with closing(sqlite3.connect(state_path)) as db:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS repositories (name TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY);
        """)
        while True:
            failed = False
            for repo in repos:
                try:
                    poll_repo(db, repo, github_token, channel, discord_token)
                except (URLError, TimeoutError, HTTPException, json.JSONDecodeError) as error:
                    logging.error("%s 轮询或播报失败：%s", repo, error)
                    failed = True
            if args.once:
                return int(failed)
            time.sleep(interval)


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(130) from None
