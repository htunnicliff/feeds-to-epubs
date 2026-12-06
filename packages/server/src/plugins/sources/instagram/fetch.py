"""Fetch recent Instagram posts with instaloader, as the signed-in user.

Run by the instagram source plugin (instagram.ts). Reads one JSON request on
stdin and writes one JSON response on stdout; nothing touches the disk.

Request:  {"sessionid": str, "accounts": [str], "since": {account: epoch_ms},
           "first_pull_posts": int, "max_posts": int}
Response: {"posts": [...], "errors": {account: str}, "fatal": null | {"kind", "message"}}

fatal.kind is "session" (signed out: paste a new sessionid), "blocked"
(rate limit, challenge or checkpoint: back off for a long time) or "error".
"""

import json
import secrets
import sys
import urllib.parse
from typing import Any, Literal, TypedDict

import instaloader
from instaloader import exceptions as ix

FatalKind = Literal["session", "blocked", "error"]


class Media(TypedDict):
    url: str
    video: bool


class PostOut(TypedDict):
    shortcode: str
    account: str
    owner: str
    timestamp: int
    caption: str
    media: list[Media]
    pinned: bool


class Fatal(TypedDict):
    kind: FatalKind
    message: str


class Response(TypedDict):
    posts: list[PostOut]
    errors: dict[str, str]
    fatal: Fatal | None


class NoWaitRateController(instaloader.RateController):
    """Never sleep for long: a rate limit ends the run, and the plugin backs off."""

    def sleep(self, secs: float) -> None:
        if secs > 20:
            raise ix.TooManyRequestsException("Instagram asked to slow down")
        super().sleep(secs)

    def handle_429(self, query_type: str) -> None:
        raise ix.TooManyRequestsException("Instagram answered 429 Too Many Requests")


def post_json(post: instaloader.Post, account: str) -> PostOut:
    media: list[Media] = []
    if post.typename == "GraphSidecar":
        for node in post.get_sidecar_nodes():
            media.append({"url": node.display_url, "video": bool(node.is_video)})
    else:
        media.append({"url": post.url, "video": bool(post.is_video)})
    return {
        "shortcode": post.shortcode,
        "account": account,
        "owner": post.owner_username,
        "timestamp": int(post.date_utc.timestamp() * 1000),
        "caption": post.caption or "",
        "media": media,
        "pinned": bool(getattr(post, "is_pinned", False)),
    }


def fatal(kind: FatalKind, message: str) -> Fatal:
    return {"kind": kind, "message": message}


def classify(err: ix.InstaloaderException) -> Fatal | None:
    if isinstance(err, (ix.LoginRequiredException, ix.LoginException)):
        return fatal("session", str(err))
    blocked = (
        ix.TooManyRequestsException,
        ix.QueryReturnedBadRequestException,
        ix.QueryReturnedForbiddenException,
    )
    if isinstance(err, blocked):
        return fatal("blocked", str(err))
    return None


def run(request: dict[str, Any]) -> Response:
    sessionid = urllib.parse.unquote(request["sessionid"].strip())
    user_id = sessionid.split(":", 1)[0]
    if not user_id.isdigit():
        bad = fatal("session", "That doesn't look like a sessionid cookie")
        return {"posts": [], "errors": {}, "fatal": bad}

    loader = instaloader.Instaloader(
        quiet=True,
        download_pictures=False,
        download_videos=False,
        download_video_thumbnails=False,
        save_metadata=False,
        compress_json=False,
        max_connection_attempts=1,
        request_timeout=30,
        iphone_support=False,
        rate_controller=lambda ctx: NoWaitRateController(ctx),
    )
    loader.load_session(
        "",
        {
            "sessionid": sessionid,
            "ds_user_id": user_id,
            "csrftoken": secrets.token_hex(16),
        },
    )

    posts: list[PostOut] = []
    errors: dict[str, str] = {}
    first = request.get("first_pull_posts", 3)
    limit = request.get("max_posts", 12)
    for account in request["accounts"]:
        since = request.get("since", {}).get(account)
        try:
            profile = instaloader.Profile.from_username(loader.context, account)
            taken = 0
            for post in profile.get_posts():
                ts = int(post.date_utc.timestamp() * 1000)
                if since is not None and ts <= since:
                    if getattr(post, "is_pinned", False):
                        continue  # pinned posts come first, whatever their age
                    break
                posts.append(post_json(post, account))
                taken += 1
                if taken >= (limit if since is not None else first):
                    break
        except ix.ProfileNotExistsException:
            errors[account] = "No such account"
        except ix.PrivateProfileNotFollowedException:
            errors[account] = "Private account you don't follow"
        except ix.InstaloaderException as err:
            kind = classify(err)
            if kind:
                return {"posts": posts, "errors": errors, "fatal": kind}
            errors[account] = str(err)
    return {"posts": posts, "errors": errors, "fatal": None}


def main() -> None:
    response: Response
    try:
        response = run(json.load(sys.stdin))
    except Exception as err:  # noqa: BLE001 - reported to the plugin, never a traceback
        failed = fatal("error", f"{type(err).__name__}: {err}")
        response = {"posts": [], "errors": {}, "fatal": failed}
    json.dump(response, sys.stdout)


if __name__ == "__main__":
    main()
