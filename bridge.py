#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 Mastodon 账号的新公开帖单向转发到 X（Twitter）。

用法:
    python3 bridge.py --init        # 记录当前最新帖，不转发历史内容
    python3 bridge.py --dry-run     # 只打印将要发布的内容，不调用 X
    python3 bridge.py --once        # 处理一次后退出（适合 launchd/cron）
    python3 bridge.py               # 常驻轮询
"""

from __future__ import annotations

import argparse
import html
import json
import logging
import mimetypes
import os
import re
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

import requests
from requests_oauthlib import OAuth1

ROOT = Path(__file__).resolve().parent
log = logging.getLogger("mastodon-to-x")


# ---------------------------------------------------------------- config

@dataclass
class Config:
    mastodon_base: str
    mastodon_token: str
    mastodon_account: str
    x_key: str
    x_secret: str
    x_token: str
    x_token_secret: str
    state_file: Path
    poll_seconds: int = 90
    batch: int = 20
    include_link: bool = True
    allow_unlisted: bool = False
    allow_sensitive: bool = False
    allow_cw: bool = False
    skip_media: bool = False
    skip_replies: bool = True
    skip_tags: set[str] = field(default_factory=lambda: {"no-x", "nobot"})

    @classmethod
    def from_env(cls) -> "Config":
        required = {
            "MASTODON_BASE": os.getenv("MASTODON_BASE", "").strip(),
            "MASTODON_TOKEN": os.getenv("MASTODON_TOKEN", "").strip(),
            "MASTODON_ACCOUNT": os.getenv("MASTODON_ACCOUNT", "").strip(),
            "X_API_KEY": os.getenv("X_API_KEY", "").strip(),
            "X_API_SECRET": os.getenv("X_API_SECRET", "").strip(),
            "X_ACCESS_TOKEN": os.getenv("X_ACCESS_TOKEN", "").strip(),
            "X_ACCESS_SECRET": os.getenv("X_ACCESS_SECRET", "").strip(),
        }
        missing = [k for k, v in required.items() if not v]
        if missing:
            raise SystemExit("缺少环境变量: " + ", ".join(missing) + "（可参考 .env.example）")

        state_file = Path(os.getenv("STATE_FILE", "state.json"))
        if not state_file.is_absolute():
            state_file = ROOT / state_file

        skip_tags = {
            t.strip().lstrip("#").lower()
            for t in os.getenv("SKIP_TAGS", "no-x,nobot").split(",")
            if t.strip()
        }

        return cls(
            mastodon_base=required["MASTODON_BASE"].rstrip("/"),
            mastodon_token=required["MASTODON_TOKEN"],
            mastodon_account=required["MASTODON_ACCOUNT"].lstrip("@"),
            x_key=required["X_API_KEY"],
            x_secret=required["X_API_SECRET"],
            x_token=required["X_ACCESS_TOKEN"],
            x_token_secret=required["X_ACCESS_SECRET"],
            state_file=state_file,
            poll_seconds=int(os.getenv("POLL_SECONDS", "90")),
            batch=int(os.getenv("BATCH", "20")),
            include_link=env_bool("INCLUDE_LINK", True),
            allow_unlisted=env_bool("ALLOW_UNLISTED", False),
            allow_sensitive=env_bool("ALLOW_SENSITIVE", False),
            allow_cw=env_bool("ALLOW_CW", False),
            skip_media=env_bool("SKIP_MEDIA", False),
            skip_replies=env_bool("SKIP_REPLIES", True),
            skip_tags=skip_tags,
        )


def env_bool(name: str, default: bool) -> bool:
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() in ("1", "true", "yes", "on")


def load_dotenv(path: Path) -> None:
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        os.environ.setdefault(key.strip(), value.strip().strip("\"'"))


def load_state(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        log.warning("state 文件损坏，将重新开始: %s", path)
        return {}


def save_state(path: Path, state: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)


# ---------------------------------------------------------------- mastodon

class Mastodon:
    def __init__(self, base: str, token: str):
        self.base = base.rstrip("/")
        self.session = requests.Session()
        self.session.headers["Authorization"] = f"Bearer {token}"

    def account_id(self, acct: str) -> str:
        resp = self.session.get(
            f"{self.base}/api/v1/accounts/lookup",
            params={"acct": acct},
            timeout=30,
        )
        resp.raise_for_status()
        return resp.json()["id"]

    def statuses(self, account_id: str, since_id: str | None = None, limit: int = 20) -> list[dict]:
        params = {
            "exclude_replies": "true",
            "exclude_reblogs": "true",
            "limit": limit,
        }
        if since_id:
            params["since_id"] = since_id
        resp = self.session.get(
            f"{self.base}/api/v1/accounts/{account_id}/statuses",
            params=params,
            timeout=30,
        )
        resp.raise_for_status()
        return resp.json()


# ---------------------------------------------------------------- x api

class X:
    def __init__(self, cfg: Config):
        self.auth = OAuth1(
            cfg.x_key,
            cfg.x_secret,
            cfg.x_token,
            cfg.x_token_secret,
        )
        self.session = requests.Session()

    def upload_media(self, data: bytes, mime: str, alt_text: str | None = None) -> str:
        category = "tweet_gif" if mime == "image/gif" else "tweet_image"
        resp = self.session.post(
            "https://upload.twitter.com/1.1/media/upload.json",
            auth=self.auth,
            files={"media": ("media", data, mime)},
            data={"media_category": category},
            timeout=120,
        )
        resp.raise_for_status()
        media_id = resp.json()["media_id_string"]

        if alt_text:
            try:
                self.session.post(
                    "https://upload.twitter.com/1.1/media/metadata/create.json",
                    auth=self.auth,
                    json={"media_id_string": media_id, "alt_text": {"text": alt_text[:1000]}},
                    timeout=30,
                )
            except requests.RequestException as exc:
                log.warning("设置图片 alt 失败（不影响发布）: %s", exc)
        return media_id

    def tweet(self, text: str, media_ids: list[str] | None = None) -> str:
        payload: dict = {"text": text}
        if media_ids:
            payload["media"] = {"media_ids": media_ids}
        resp = self.session.post(
            "https://api.x.com/2/tweets",
            auth=self.auth,
            json=payload,
            timeout=30,
        )
        if resp.status_code == 429:
            reset = resp.headers.get("x-rate-limit-reset", "unknown")
            raise RuntimeError(f"X 限流，reset={reset}")
        resp.raise_for_status()
        return resp.json()["data"]["id"]


# ---------------------------------------------------------------- text

URL_RE = re.compile(r"https?://[^\s]+")


def _char_weight(ch: str) -> int:
    """近似 X 的加权字符数：CJK/emoji 记 2，普通字符记 1。"""
    code = ord(ch)
    if code in (0xFE0E, 0xFE0F, 0x200D, 0x20E3):
        return 0
    if 0x1F000 <= code <= 0x1FAFF or 0x2600 <= code <= 0x27BF:
        return 2
    if (
        0x1100 <= code <= 0x115F
        or 0x2E80 <= code <= 0xA4CF
        or 0xAC00 <= code <= 0xD7A3
        or 0xF900 <= code <= 0xFAFF
        or 0xFE30 <= code <= 0xFE4F
        or 0xFF00 <= code <= 0xFF60
        or 0xFFE0 <= code <= 0xFFE6
        or 0x20000 <= code <= 0x3FFFD
    ):
        return 2
    return 1


def weighted_len(text: str) -> int:
    total, pos = 0, 0
    for match in URL_RE.finditer(text):
        total += sum(_char_weight(ch) for ch in text[pos:match.start()]) + 23
        pos = match.end()
    total += sum(_char_weight(ch) for ch in text[pos:])
    return total


def truncate(text: str, limit: int) -> str:
    if weighted_len(text) <= limit:
        return text
    out: list[str] = []
    weight, i = 0, 0
    while i < len(text):
        url = URL_RE.match(text, i)
        if url:
            if weight + 23 > limit:
                break
            out.append(url.group(0))
            weight += 23
            i = url.end()
            continue
        cw = _char_weight(text[i])
        if weight + cw > limit:
            break
        out.append(text[i])
        weight += cw
        i += 1
    return "".join(out).rstrip()


def to_plain_text(content: str) -> str:
    """把 Mastodon status 的 HTML 转成适合 X 的纯文本。"""
    text = re.sub(r"(?is)<img\b[^>]*alt=\"([^\"]*)\"[^>]*>", r"\1", content)
    text = re.sub(r"(?is)<br\s*/?>", "\n", text)
    text = re.sub(r"(?is)</p>\s*<p[^>]*>", "\n\n", text)

    def replace_anchor(match: re.Match) -> str:
        attrs, inner = match.group(1), match.group(2)
        visible = html.unescape(re.sub(r"<[^>]+>", "", inner))
        href_match = re.search(r'href="([^"]+)"', attrs)
        if not href_match:
            return visible
        href = html.unescape(href_match.group(1))
        # 提及和话题标签保留可见文本，普通链接保留完整 URL
        if "mention" in attrs or "hashtag" in attrs:
            return visible
        if re.match(r"^https?://[^/]+/@", href):
            return visible
        return href

    text = re.sub(r"(?is)<a\b([^>]*)>(.*?)</a>", replace_anchor, text)
    text = re.sub(r"(?s)<[^>]+>", "", text)
    text = html.unescape(text)
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def compose(status: dict, include_link: bool = True, allow_cw: bool = False) -> str:
    body = to_plain_text(status.get("content") or "")
    cw = (status.get("spoiler_text") or "").strip()
    if cw and allow_cw:
        body = f"CW: {cw}\n\n{body}".strip()
    if not body:
        body = cw

    link = status.get("url") or status.get("uri") or ""
    suffix = f"\n\n{link}" if include_link and link and link not in body else ""

    budget = 280 - weighted_len(suffix)
    if budget < 40:
        suffix = ""
        budget = 280

    if weighted_len(body) > budget:
        body = truncate(body, max(budget - 1, 1)).rstrip() + "…"

    return (body + suffix).strip()


# ---------------------------------------------------------------- forwarding

def should_forward(status: dict, cfg: Config) -> bool:
    if status.get("reblog"):
        return False
    if cfg.skip_replies and status.get("in_reply_to_id"):
        return False

    visibility = status.get("visibility")
    if visibility == "public":
        pass
    elif visibility == "unlisted" and cfg.allow_unlisted:
        pass
    else:
        return False

    if status.get("sensitive") and not cfg.allow_sensitive:
        return False
    if status.get("spoiler_text") and not cfg.allow_cw:
        return False

    tags = {t.get("name", "").lower() for t in status.get("tags", [])}
    if tags & cfg.skip_tags:
        return False
    return True


def download_image(url: str) -> tuple[bytes, str] | None:
    resp = requests.get(url, timeout=60)
    resp.raise_for_status()
    mime = resp.headers.get("Content-Type", "").split(";")[0].strip()
    if not mime:
        mime = mimetypes.guess_type(url)[0] or "image/jpeg"

    if mime not in ("image/jpeg", "image/png", "image/webp", "image/gif"):
        log.warning("不支持的图片类型 %s: %s", mime, url)
        return None

    limit = 15 * 1024 * 1024 if mime == "image/gif" else 5 * 1024 * 1024
    if len(resp.content) > limit:
        log.warning("图片超过 X 大小限制（%d bytes），跳过: %s", len(resp.content), url)
        return None
    return resp.content, mime


def forward(status: dict, x: X, cfg: Config) -> str:
    media_ids: list[str] = []
    attachments = [] if cfg.skip_media else (status.get("media_attachments") or [])
    for attachment in attachments[:4]:
        if attachment.get("type") != "image":
            log.info("跳过非图片附件: %s", attachment.get("type"))
            continue
        url = attachment.get("url")
        if not url:
            continue
        try:
            downloaded = download_image(url)
        except requests.RequestException as exc:
            log.warning("下载图片失败 %s: %s", url, exc)
            continue
        if not downloaded:
            continue
        data, mime = downloaded
        try:
            media_ids.append(x.upload_media(data, mime, attachment.get("description")))
        except requests.RequestException as exc:
            log.warning("上传图片失败 %s: %s", url, exc)

    text = compose(status, cfg.include_link, cfg.allow_cw)
    return x.tweet(text, media_ids or None)


def process_once(mastodon: Mastodon, x: X, cfg: Config, state: dict, dry_run: bool = False) -> int:
    account_id = state.get("account_id")
    if not account_id:
        account_id = mastodon.account_id(cfg.mastodon_account)
        state["account_id"] = account_id
        if not dry_run:
            save_state(cfg.state_file, state)

    last_id = state.get("last_status_id")
    statuses = mastodon.statuses(account_id, since_id=last_id, limit=cfg.batch)
    statuses.sort(key=lambda s: int(s["id"]))

    # 首次运行只记录水位，避免把历史帖一次性刷到 X
    if not last_id:
        if statuses:
            state["last_status_id"] = statuses[-1]["id"]
            if not dry_run:
                save_state(cfg.state_file, state)
            log.info("初始化完成，水位设为 %s（未转发历史帖）", statuses[-1]["id"])
        else:
            log.info("账号还没有帖子，等待新内容")
        return 0

    forwarded = 0
    failures: dict[str, int] = state.setdefault("failures", {})
    for status in statuses:
        if not should_forward(status, cfg):
            log.debug("跳过 %s (visibility=%s, cw=%r)", status["id"], status.get("visibility"), status.get("spoiler_text"))
            if not dry_run:
                state["last_status_id"] = status["id"]
                save_state(cfg.state_file, state)
            continue

        if dry_run:
            print(f"--- {status['id']} ({status.get('visibility')}) ---")
            print(compose(status, cfg.include_link, cfg.allow_cw))
            print()
            continue

        try:
            tweet_id = forward(status, x, cfg)
        except Exception:
            count = failures.get(status["id"], 0) + 1
            failures[status["id"]] = count
            log.exception("转发 %s 失败（第 %d 次）", status["id"], count)
            if count >= 3:
                log.error("放弃 %s，水位继续前移", status["id"])
                failures.pop(status["id"], None)
                state["last_status_id"] = status["id"]
                save_state(cfg.state_file, state)
                continue
            # 保留水位，下一轮重试这一条以及它后面的帖
            save_state(cfg.state_file, state)
            break

        state.setdefault("posted", {})[status["id"]] = tweet_id
        failures.pop(status["id"], None)
        state["last_status_id"] = status["id"]
        forwarded += 1
        log.info("已转发 %s -> %s", status["id"], tweet_id)
        save_state(cfg.state_file, state)

    log.info("本轮处理 %d 条，转发 %d 条", len(statuses), forwarded)
    return forwarded


# ---------------------------------------------------------------- main

def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Mastodon -> X 单向转发")
    parser.add_argument("--init", action="store_true", help="记录当前最新帖为水位后退出")
    parser.add_argument("--once", action="store_true", help="只处理一次")
    parser.add_argument("--dry-run", action="store_true", help="只打印将要发布的内容，不调用 X")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )
    load_dotenv(ROOT / ".env")
    cfg = Config.from_env()
    state = load_state(cfg.state_file)
    mastodon = Mastodon(cfg.mastodon_base, cfg.mastodon_token)
    x = X(cfg)

    if args.init:
        account_id = mastodon.account_id(cfg.mastodon_account)
        latest = mastodon.statuses(account_id, limit=1)
        state["account_id"] = account_id
        if latest:
            state["last_status_id"] = latest[0]["id"]
        save_state(cfg.state_file, state)
        log.info("初始化完成，account_id=%s，水位=%s", account_id, state.get("last_status_id"))
        return

    while True:
        try:
            process_once(mastodon, x, cfg, state, dry_run=args.dry_run)
        except Exception:
            log.exception("轮询失败")
            if args.once or args.dry_run:
                raise
        if args.once or args.dry_run:
            break
        time.sleep(max(cfg.poll_seconds, 15))


if __name__ == "__main__":
    main()
