import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  BLOCKED_BACKOFF_HOURS,
  createInstagramSource,
  type FetchedPost,
  type FetchRequest,
  type FetchResponse,
  MIN_GAP_HOURS,
  postToItem,
} from "../../src/plugins/sources/instagram/instagram.ts";
import { PermanentError, RetryableError } from "../../src/plugins/types.ts";
import { describeSourceContract, fakeCtx } from "../kit/plugin-kit.ts";

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 6, 12);

const post = (
  shortcode: string,
  account: string,
  hoursAgo: number,
  extra: Partial<FetchedPost> = {},
): FetchedPost => ({
  shortcode,
  account,
  owner: account,
  timestamp: T0 - hoursAgo * HOUR,
  caption: `Caption for ${shortcode}\n\nSecond <para>`,
  media: [{ url: `https://scontent.cdninstagram.com/${shortcode}.jpg`, video: false }],
  pinned: false,
  ...extra,
});

/** A fake instaloader that honors `since` like fetch.py does. */
function fakeFetcher(all: FetchedPost[], fatal: FetchResponse["fatal"] = null) {
  const calls: FetchRequest[] = [];
  const fetcher = async (req: FetchRequest, signal: AbortSignal): Promise<FetchResponse> => {
    signal.throwIfAborted();
    calls.push(req);
    const posts = req.accounts.flatMap((a) =>
      all
        .filter(
          (p) => p.account === a && (req.since[a] === undefined || p.timestamp > req.since[a]),
        )
        .slice(0, req.since[a] === undefined ? req.first_pull_posts : req.max_posts),
    );
    return { posts, errors: {}, fatal };
  };
  return { fetcher, calls };
}

const config = { accounts: ["@NASA", "natgeo"] };
const secrets = { sessionid: "12345%3Aabc%3A27" };
const posts = [post("a1", "nasa", 1), post("a2", "nasa", 5), post("b1", "natgeo", 2)];

describeSourceContract(
  createInstagramSource({ fetcher: fakeFetcher(posts).fetcher, now: () => T0 }),
  {
    config,
    secrets,
    fixtures: {},
  },
);

const source = (f = fakeFetcher(posts), now = () => T0) =>
  createInstagramSource({ fetcher: f.fetcher, now, random: () => 0 });

describe("instagram source", () => {
  it("turns posts into articles, oldest first, and remembers the newest per account", async () => {
    const f = fakeFetcher(posts);
    const ctx = fakeCtx({ hosts: [], secrets }).ctx;
    const cfg = source(f).config.parse(config);
    const { items, cursor } = await source(f).pull(ctx, cfg);
    expect(f.calls[0]).toMatchObject({
      accounts: ["nasa", "natgeo"],
      sessionid: secrets.sessionid,
    });
    expect(items.map((i) => i.id)).toEqual(["instagram:a2", "instagram:b1", "instagram:a1"]);
    expect(JSON.parse(cursor!)).toEqual({ nasa: T0 - HOUR, natgeo: T0 - 2 * HOUR });
  });

  it("reads Instagram at most once every few hours, whatever asks", async () => {
    const f = fakeFetcher(posts);
    let t = T0;
    const s = source(f, () => t);
    const { ctx } = fakeCtx({ hosts: [], secrets });
    const cfg = s.config.parse(config);
    await s.pull(ctx, cfg);
    t += HOUR;
    expect(await s.pull(ctx, cfg)).toEqual({ items: [] });
    t = T0 + MIN_GAP_HOURS * HOUR;
    await s.pull(ctx, cfg);
    expect(f.calls).toHaveLength(2);
  });

  it("says plainly when the session has expired", async () => {
    const f = fakeFetcher([], { kind: "session", message: "Login required" });
    const s = source(f);
    const { ctx } = fakeCtx({ hosts: [], secrets });
    await expect(s.pull(ctx, s.config.parse(config))).rejects.toThrow(PermanentError);
    await expect(
      source(f).pull(fakeCtx({ hosts: [], secrets }).ctx, s.config.parse(config)),
    ).rejects.toThrow(/session expired.*paste a new sessionid/);
  });

  it("backs off for a day when Instagram limits or challenges", async () => {
    const f = fakeFetcher([], { kind: "blocked", message: "429" });
    let t = T0;
    const s = source(f, () => t);
    const { ctx } = fakeCtx({ hosts: [], secrets });
    const cfg = s.config.parse(config);
    await expect(s.pull(ctx, cfg)).rejects.toThrow(RetryableError);
    t += (BLOCKED_BACKOFF_HOURS - 1) * HOUR;
    expect(await s.pull(ctx, cfg)).toEqual({ items: [] });
    expect(f.calls).toHaveLength(1);
  });

  it("needs a saved sessionid", async () => {
    const s = source();
    await expect(s.pull(fakeCtx({ hosts: [] }).ctx, s.config.parse(config))).rejects.toThrow(
      /No Instagram sessionid/,
    );
  });

  it("rejects things that aren't usernames", () => {
    expect(() => source().config.parse({ accounts: ["https://instagram.com/x"] })).toThrow();
    expect(() => source().config.parse({ accounts: [] })).toThrow();
  });

  it("escapes captions and links every picture of a carousel", () => {
    const item = postToItem(
      post("c1", "nasa", 0, {
        caption: "Launch <script>alert(1)</script> day\nline two",
        media: [
          { url: "https://scontent.cdninstagram.com/1.jpg?x=1&y=2", video: false },
          { url: "https://scontent.cdninstagram.com/2.jpg", video: true },
        ],
      }),
    );
    expect(item.title).toBe("@nasa: Launch <script>alert(1)</script> day");
    expect(item.html).not.toContain("<script>");
    expect(item.html).toContain("&lt;script&gt;");
    expect(item.html).toContain('src="https://scontent.cdninstagram.com/1.jpg?x=1&amp;y=2"');
    expect(item.html).toContain("watch on Instagram");
    expect(item.assets.map((a) => a.ref)).toEqual([
      "https://scontent.cdninstagram.com/1.jpg?x=1&y=2",
      "https://scontent.cdninstagram.com/2.jpg",
    ]);
    expect(item.url).toBe("https://www.instagram.com/p/c1/");
  });
});

/** fetch.py against a stand-in instaloader package: the JSON plumbing, not Instagram. */
const hasPython = (() => {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasPython)("fetch.py", () => {
  const script = path.resolve(import.meta.dirname, "../../src/plugins/sources/instagram/fetch.py");
  const stub = mkdtempSync(path.join(tmpdir(), "fake-instaloader-"));
  mkdirSync(path.join(stub, "instaloader"));
  writeFileSync(
    path.join(stub, "instaloader", "exceptions.py"),
    `class InstaloaderException(Exception): pass
class LoginRequiredException(InstaloaderException): pass
class LoginException(InstaloaderException): pass
class ConnectionException(InstaloaderException): pass
class TooManyRequestsException(ConnectionException): pass
class QueryReturnedBadRequestException(InstaloaderException): pass
class QueryReturnedForbiddenException(InstaloaderException): pass
class ProfileNotExistsException(InstaloaderException): pass
class PrivateProfileNotFollowedException(InstaloaderException): pass
`,
  );
  writeFileSync(
    path.join(stub, "instaloader", "__init__.py"),
    `import datetime, os
from . import exceptions
from .exceptions import *
class RateController:
    def __init__(self, ctx): pass
    def sleep(self, secs): pass
class Ctx: pass
class Instaloader:
    def __init__(self, **kw):
        self.context = Ctx()
        self.context.rc = kw["rate_controller"](self.context)
    def load_session(self, username, data):
        self.context.cookies = data
class Post:
    def __init__(self, code, hours, pinned=False, sidecar=False):
        self.shortcode = code
        self.date_utc = datetime.datetime(2026, 12, 6, 12, tzinfo=datetime.timezone.utc) - datetime.timedelta(hours=hours)
        self.caption = "cap " + code
        self.typename = "GraphSidecar" if sidecar else "GraphImage"
        self.url = "https://cdn/" + code + ".jpg"
        self.is_video = False
        self.is_pinned = pinned
        self.owner_username = "nasa"
    def get_sidecar_nodes(self):
        class N: pass
        for i in range(2):
            n = N(); n.display_url = f"https://cdn/{self.shortcode}-{i}.jpg"; n.is_video = i == 1
            yield n
class Profile:
    @classmethod
    def from_username(cls, ctx, name):
        mode = os.environ.get("FAKE_MODE", "")
        if mode == "login": raise LoginRequiredException("login")
        if mode == "429": ctx.rc.handle_429("x")
        if name == "ghost": raise ProfileNotExistsException("nope")
        p = cls(); p.ctx = ctx; return p
    def get_posts(self):
        yield Post("pin", 500, pinned=True)
        yield Post("new", 1, sidecar=True)
        yield Post("old", 48)
`,
  );
  const run = (request: object, mode = "") =>
    JSON.parse(
      execFileSync("python3", [script], {
        input: JSON.stringify(request),
        env: { PATH: process.env.PATH, PYTHONPATH: stub, FAKE_MODE: mode },
      }).toString(),
    ) as FetchResponse & { posts: (FetchedPost & { pinned: boolean })[] };
  const since = Date.UTC(2026, 12 - 1, 6, 12) - 24 * HOUR;

  it("returns posts newer than the cursor, skipping old pinned ones", () => {
    const out = run({
      sessionid: "123%3Aabc",
      accounts: ["nasa", "ghost"],
      since: { nasa: since },
    });
    expect(out.fatal).toBeNull();
    expect(out.posts.map((p) => p.shortcode)).toEqual(["new"]);
    expect(out.posts[0].media).toEqual([
      { url: "https://cdn/new-0.jpg", video: false },
      { url: "https://cdn/new-1.jpg", video: true },
    ]);
    expect(out.errors).toEqual({ ghost: "No such account" });
  });

  it("takes only a few posts on the first read", () => {
    const out = run({ sessionid: "123:abc", accounts: ["nasa"], since: {}, first_pull_posts: 2 });
    expect(out.posts.map((p) => p.shortcode)).toEqual(["pin", "new"]);
  });

  it("reports an expired session, a rate limit and a bad cookie as fatal", () => {
    expect(run({ sessionid: "1:a", accounts: ["nasa"] }, "login").fatal?.kind).toBe("session");
    expect(run({ sessionid: "1:a", accounts: ["nasa"] }, "429").fatal?.kind).toBe("blocked");
    expect(run({ sessionid: "nonsense", accounts: ["nasa"] }).fatal?.kind).toBe("session");
  });
});
