import { type DefaultTreeAdapterMap, parse } from "parse5";

/**
 * Allowlist HTML sanitizer that emits well-formed XHTML for EPUB chapters.
 *
 * - Known-safe tags are kept with a per-tag attribute allowlist.
 * - Dangerous containers (script, style, iframe, form, ...) are dropped with
 *   their content; any other unknown element is unwrapped (text kept).
 * - Links keep only http(s)/mailto hrefs. Images are kept only when the
 *   resolver maps them to an EPUB-internal asset; tracking pixels are dropped.
 * - Layout tables (newsletter scaffolding) are flattened to divs.
 */

type P5Node = DefaultTreeAdapterMap["node"];
type P5Element = DefaultTreeAdapterMap["element"];

export type SNode =
  | { type: "text"; value: string }
  | { type: "el"; tag: string; attrs: Record<string, string>; children: SNode[] };

export interface SanitizeOptions {
  /**
   * Map an image reference (absolute http(s) URL or `cid:`) to the path the
   * chapter should use inside the EPUB, or null to drop the image.
   */
  resolveImage?: (ref: string) => string | null;
  /** Base URL for resolving relative links and images. */
  baseUrl?: string;
  /** Extra tracker hostnames to drop images from. */
  trackerHosts?: readonly string[];
  /** Remove emoji the reader has no font for (see stripEmoji). */
  stripEmoji?: boolean;
  /**
   * The item's title, shown by the chapter itself: a first heading that
   * only repeats it is removed.
   */
  title?: string;
  /**
   * Shift headings down so the content's top level is this one (1–6),
   * keeping it under the chapter's own title. Headings are never promoted.
   */
  topHeading?: number;
}

const VOID = new Set(["br", "hr", "img", "col", "wbr"]);

const DROP_WITH_CONTENT = new Set([
  "script",
  "style",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "form",
  "input",
  "button",
  "select",
  "option",
  "optgroup",
  "textarea",
  "noscript",
  "template",
  "head",
  "title",
  "meta",
  "link",
  "base",
  "video",
  "audio",
  "source",
  "track",
  "canvas",
  "svg",
  "math",
  "map",
  "area",
  "dialog",
  "portal",
  "slot",
  "param",
]);

const COMMON: readonly string[] = ["title", "lang", "dir", "id"];
const ALLOWED: Record<string, readonly string[]> = {
  p: [],
  br: [],
  hr: [],
  h1: [],
  h2: [],
  h3: [],
  h4: [],
  h5: [],
  h6: [],
  blockquote: ["cite"],
  pre: [],
  code: [],
  em: [],
  strong: [],
  b: [],
  i: [],
  u: [],
  s: [],
  sub: [],
  sup: [],
  small: [],
  mark: [],
  span: [],
  div: [],
  section: [],
  article: [],
  header: [],
  footer: [],
  aside: [],
  main: [],
  nav: [],
  abbr: [],
  cite: [],
  q: ["cite"],
  time: ["datetime"],
  del: [],
  ins: [],
  kbd: [],
  samp: [],
  var: [],
  dfn: [],
  bdi: [],
  bdo: [],
  a: ["href"],
  img: ["src", "alt", "width", "height"],
  ul: [],
  ol: ["start", "reversed", "type"],
  li: ["value"],
  dl: [],
  dt: [],
  dd: [],
  figure: [],
  figcaption: [],
  details: [],
  summary: [],
  table: [],
  caption: [],
  thead: [],
  tbody: [],
  tfoot: [],
  tr: [],
  th: ["colspan", "rowspan", "scope"],
  td: ["colspan", "rowspan"],
  colgroup: ["span"],
  col: ["span"],
};

/** Tags HTML allows but XHTML/EPUB readers handle poorly; rename to safe equivalents. */
const RENAME: Record<string, string> = {
  center: "div",
  font: "span",
  big: "span",
  tt: "code",
  strike: "s",
  main: "div",
  nav: "div",
};

export const DEFAULT_TRACKER_HOSTS: readonly string[] = [
  "list-manage.com",
  "mailchimp.com",
  "sendgrid.net",
  "ct.sendgrid.net",
  "mandrillapp.com",
  "mailgun.org",
  "email.mg",
  "substackcdn.com/open",
  "pixel.substack.com",
  "beehiiv.com/track",
  "convertkit-mail.com",
  "ck.page/open",
  "google-analytics.com",
  "doubleclick.net",
  "facebook.com/tr",
  "mixpanel.com",
  "hubspot.com",
  "hs-analytics.net",
  "returnpath.net",
  "litmus.com",
  "emltrk.com",
  "mailtrack.io",
  "bit.ly",
  "awstrack.me",
  "sparkpostmail.com",
];

function attrsOf(el: P5Element): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of el.attrs) if (!a.prefix) out[a.name.toLowerCase()] = a.value;
  return out;
}

function toSNodes(nodes: P5Node[]): SNode[] {
  const out: SNode[] = [];
  for (const n of nodes) {
    if (n.nodeName === "#text")
      out.push({ type: "text", value: (n as DefaultTreeAdapterMap["textNode"]).value });
    else if ("tagName" in n) {
      const el = n;
      const children = el.tagName === "template" ? [] : toSNodes(el.childNodes);
      out.push({ type: "el", tag: el.tagName.toLowerCase(), attrs: attrsOf(el), children });
    }
  }
  return out;
}

/** Widest image worth fetching from a srcset for an e-reader page. */
const SRCSET_MAX_WIDTH = 1600;

/**
 * Pick a candidate from a srcset: the widest at most SRCSET_MAX_WIDTH
 * (or the narrowest when all are wider), or the highest density up to 2x.
 */
export function pickFromSrcset(srcset: string): string | null {
  const candidates = srcset
    .split(/,\s+(?=\S)/)
    .map((part) => {
      const [url = "", descriptor = ""] = part.trim().split(/\s+/);
      const m = /^(\d+(?:\.\d+)?)([wx])$/i.exec(descriptor);
      return {
        url: url.replace(/,$/, ""),
        w: m?.[2].toLowerCase() === "w" ? Number(m[1]) : null,
        x: m?.[2].toLowerCase() === "x" ? Number(m[1]) : m ? null : 1,
      };
    })
    .filter((c) => c.url && !c.url.startsWith("data:"));
  if (candidates.length === 0) return null;
  const byWidth = candidates.filter((c) => c.w !== null).sort((a, b) => a.w! - b.w!);
  if (byWidth.length > 0)
    return (byWidth.filter((c) => c.w! <= SRCSET_MAX_WIDTH).at(-1) ?? byWidth[0]).url;
  const byDensity = candidates.filter((c) => c.x !== null).sort((a, b) => a.x! - b.x!);
  return (byDensity.filter((c) => c.x! <= 2).at(-1) ?? byDensity[0] ?? candidates[0]).url;
}

const LAZY_SRC = ["data-src", "data-original", "data-lazy-src", "data-url"];

/**
 * The image URL an img element really shows: its src, unless that is
 * missing or a data: placeholder, in which case a lazy-loading attribute
 * (data-src and friends) or the best srcset candidate.
 */
function realImageSrc(attrs: Record<string, string>): string | null {
  const src = attrs.src?.trim();
  if (src && !src.toLowerCase().startsWith("data:")) return src;
  for (const name of LAZY_SRC) {
    const v = attrs[name]?.trim();
    if (v && !v.toLowerCase().startsWith("data:")) return v;
  }
  const set = attrs.srcset ?? attrs["data-srcset"];
  return set ? pickFromSrcset(set) : null;
}

/** Source types readers handle, best first; others (WebP, AVIF) are a last resort. */
const PREFERRED_SOURCE_TYPES = ["image/jpeg", "image/png", "image/gif", ""];

/**
 * Give every img its real src (see realImageSrc), and unwrap picture
 * elements to their img, filling a missing src from the picture's
 * source elements (JPEG/PNG/GIF first).
 */
function normalizeImages(nodes: SNode[]): SNode[] {
  const out: SNode[] = [];
  for (const n of nodes) {
    if (n.type === "text") {
      out.push(n);
      continue;
    }
    if (n.tag === "img") {
      const src = realImageSrc(n.attrs);
      out.push({ ...n, attrs: { ...n.attrs, src: src ?? "" } });
      continue;
    }
    if (n.tag === "picture") {
      const sources = n.children.filter(
        (c): c is SNode & { type: "el" } => c.type === "el" && c.tag === "source",
      );
      const ranked = sources
        .map((c) => ({
          set: c.attrs.srcset ?? c.attrs["data-srcset"] ?? "",
          rank: PREFERRED_SOURCE_TYPES.indexOf((c.attrs.type ?? "").toLowerCase()),
        }))
        .filter((c) => c.set)
        .sort((a, b) => (a.rank === -1 ? 99 : a.rank) - (b.rank === -1 ? 99 : b.rank));
      const fallback = ranked.length ? pickFromSrcset(ranked[0].set) : null;
      const rest = n.children.filter((child) => !sources.includes(child as never));
      for (const child of normalizeImages(rest)) {
        if (child.type === "el" && child.tag === "img" && !child.attrs.src && fallback)
          child.attrs.src = fallback;
        out.push(child);
      }
      continue;
    }
    out.push({ ...n, children: normalizeImages(n.children) });
  }
  return out;
}

function safeUrl(
  value: string,
  base: string | undefined,
  schemes: readonly string[],
): string | null {
  // URLs never legitimately contain control characters; strip them so
  // "java\tscript:" can't sneak past the scheme check.
  // oxlint-disable-next-line no-control-regex
  const trimmed = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  if (!trimmed) return null;
  try {
    const url = base ? new URL(trimmed, base) : new URL(trimmed);
    return schemes.includes(url.protocol) ? url.toString() : null;
  } catch {
    return null;
  }
}

function isTrackingPixel(
  attrs: Record<string, string>,
  src: string,
  trackers: readonly string[],
): boolean {
  const w = Number.parseInt(attrs.width ?? "", 10);
  const h = Number.parseInt(attrs.height ?? "", 10);
  if ((w >= 0 && w <= 2 && !Number.isNaN(w)) || (h >= 0 && h <= 2 && !Number.isNaN(h))) return true;
  const style = (attrs.style ?? "").replace(/\s+/g, "").toLowerCase();
  if (/display:none|visibility:hidden|(?:^|;)(?:width|height):[01]px/.test(style)) return true;
  if (src.startsWith("cid:")) return false;
  try {
    const u = new URL(src);
    const hostPath = (u.hostname + u.pathname).toLowerCase();
    return trackers.some((t) => {
      const [host, ...path] = t.split("/");
      const hostMatch = u.hostname === host || u.hostname.endsWith(`.${host}`);
      return path.length === 0 ? hostMatch : hostMatch && hostPath.includes(`/${path.join("/")}`);
    });
  } catch {
    return true;
  }
}

function hasDescendant(node: SNode, tags: ReadonlySet<string>): boolean {
  if (node.type !== "el") return false;
  return node.children.some((c) => c.type === "el" && (tags.has(c.tag) || hasDescendant(c, tags)));
}

function rows(table: SNode): SNode[] {
  const out: SNode[] = [];
  const visit = (n: SNode) => {
    if (n.type !== "el") return;
    for (const c of n.children) {
      if (c.type !== "el") continue;
      if (c.tag === "tr") out.push(c);
      else if (c.tag === "thead" || c.tag === "tbody" || c.tag === "tfoot") visit(c);
    }
  };
  visit(table);
  return out;
}

/**
 * Newsletters lay out pages with tables. Treat a table as layout when it
 * says so (role=presentation/none), nests another table, or is a single
 * column with no header cells.
 */
function isLayoutTable(node: SNode & { type: "el" }): boolean {
  const role = (node.attrs.role ?? "").toLowerCase();
  if (role === "presentation" || role === "none") return true;
  if (hasDescendant(node, new Set(["table"]))) return true;
  const rs = rows(node);
  const hasTh = hasDescendant(node, new Set(["th"]));
  return (
    !hasTh &&
    rs.every(
      (r) =>
        r.type === "el" &&
        r.children.filter((c) => c.type === "el" && (c.tag === "td" || c.tag === "th")).length <= 1,
    )
  );
}

function flattenTable(node: SNode & { type: "el" }): SNode[] {
  const out: SNode[] = [];
  const visit = (n: SNode) => {
    if (n.type === "text") {
      if (n.value.trim()) out.push(n);
      return;
    }
    if (["table", "thead", "tbody", "tfoot", "tr", "colgroup", "col"].includes(n.tag)) {
      if (n.tag !== "colgroup" && n.tag !== "col") n.children.forEach(visit);
      return;
    }
    if (n.tag === "td" || n.tag === "th") {
      out.push({ type: "el", tag: "div", attrs: {}, children: n.children });
      return;
    }
    if (n.tag === "caption") {
      out.push({ type: "el", tag: "p", attrs: {}, children: n.children });
      return;
    }
    out.push(n);
  };
  node.children.forEach(visit);
  return out;
}

/**
 * An id that is a valid XML name, so EPUB checkers accept it: characters
 * outside [A-Za-z0-9_.-] become "_", and a leading digit, dot or hyphen
 * gets an "x" in front ("fn:1" → "fn_1", "1" → "x1"). Links to the id are
 * rewritten the same way, so they still match.
 */
function xmlId(value: string): string {
  const id = value.trim().replace(/[^A-Za-z0-9_.-]/g, "_");
  return id && !/^[A-Za-z_]/.test(id) ? `x${id}` : id;
}

/**
 * The fragment of a link to a spot in the same document ("#fn1", or the
 * item's own URL plus "#fn1"), decoded; null for any other link.
 */
function samePageFragment(href: string, base: string | undefined): string | null {
  const raw = href.trim();
  let hash: string | null = null;
  if (raw.startsWith("#")) hash = raw.slice(1);
  else if (base) {
    try {
      const url = new URL(raw, base);
      const page = new URL(base);
      if (url.hash && url.origin === page.origin && url.pathname === page.pathname)
        hash = url.hash.slice(1);
    } catch {
      return null;
    }
  }
  if (!hash) return null;
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

/**
 * Make ids unique (the first keeps it) and drop in-page links whose target
 * didn't survive sanitizing, so no link points nowhere.
 */
function fixInPageLinks(nodes: SNode[]): void {
  const ids = new Set<string>();
  const walkIds = (list: SNode[]) => {
    for (const n of list) {
      if (n.type !== "el") continue;
      if (n.attrs.id !== undefined) {
        if (ids.has(n.attrs.id)) delete n.attrs.id;
        else ids.add(n.attrs.id);
      }
      walkIds(n.children);
    }
  };
  const walkLinks = (list: SNode[]) => {
    for (const n of list) {
      if (n.type !== "el") continue;
      if (n.tag === "a" && n.attrs.href?.startsWith("#") && !ids.has(n.attrs.href.slice(1)))
        delete n.attrs.href;
      walkLinks(n.children);
    }
  };
  walkIds(nodes);
  walkLinks(nodes);
}

function clean(
  nodes: SNode[],
  opts: Required<Pick<SanitizeOptions, "trackerHosts">> & SanitizeOptions,
): SNode[] {
  const out: SNode[] = [];
  for (const node of nodes) {
    if (node.type === "text") {
      out.push(node);
      continue;
    }
    let tag = RENAME[node.tag] ?? node.tag;
    if (DROP_WITH_CONTENT.has(node.tag)) continue;
    if (tag === "table" && isLayoutTable(node)) {
      out.push(...clean(flattenTable(node), opts));
      continue;
    }
    const allowed = ALLOWED[tag];
    if (!allowed) {
      // Unknown element (incl. html/body): keep its content.
      out.push(...clean(node.children, opts));
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const name of [...COMMON, ...allowed]) {
      const value = node.attrs[name];
      if (value !== undefined) attrs[name] = value;
    }
    if (attrs.dir && !["ltr", "rtl", "auto"].includes(attrs.dir)) delete attrs.dir;
    if (attrs.id !== undefined) attrs.id = xmlId(attrs.id);
    if (tag === "a") {
      // Old-style anchors (<a name="fn1">) are link targets too.
      if (attrs.id === undefined && node.attrs.name) attrs.id = xmlId(node.attrs.name);
      const fragment = attrs.href === undefined ? null : samePageFragment(attrs.href, opts.baseUrl);
      const href =
        fragment !== null
          ? `#${xmlId(fragment)}`
          : attrs.href === undefined
            ? null
            : safeUrl(attrs.href, opts.baseUrl, ["http:", "https:", "mailto:"]);
      if (href) attrs.href = href;
      else delete attrs.href;
    }
    if (attrs.id === "") delete attrs.id;
    if (tag === "img") {
      const rawSrc = (node.attrs.src ?? "").trim();
      const src = rawSrc.toLowerCase().startsWith("cid:")
        ? rawSrc
        : safeUrl(rawSrc, opts.baseUrl, ["http:", "https:"]);
      if (!src || isTrackingPixel(node.attrs, src, opts.trackerHosts)) continue;
      const internal = opts.resolveImage?.(src) ?? null;
      if (!internal) {
        // Can't embed it: keep the alt text so meaning isn't lost.
        if (attrs.alt?.trim()) out.push({ type: "text", value: `[${attrs.alt.trim()}]` });
        continue;
      }
      attrs.src = internal;
      attrs.alt ??= "";
      for (const dim of ["width", "height"] as const)
        if (attrs[dim] !== undefined && !/^\d{1,5}$/.test(attrs[dim])) delete attrs[dim];
    }
    for (const n of ["colspan", "rowspan", "span", "start", "value"])
      if (attrs[n] !== undefined && !/^-?\d{1,4}$/.test(attrs[n])) delete attrs[n];
    if (attrs.reversed !== undefined) attrs.reversed = "reversed";
    tag = tag.toLowerCase();
    out.push({ type: "el", tag, attrs, children: VOID.has(tag) ? [] : clean(node.children, opts) });
  }
  return out;
}

/** Remove characters that are not allowed in XML 1.0. */
function xmlChars(s: string): string {
  // oxlint-disable-next-line no-control-regex
  return s.replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, "");
}

export function escapeXml(s: string): string {
  return xmlChars(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeAttr(s: string): string {
  return escapeXml(s).replace(/"/g, "&quot;");
}

export function serializeXhtml(nodes: SNode[]): string {
  let out = "";
  for (const n of nodes) {
    if (n.type === "text") {
      out += escapeXml(n.value);
      continue;
    }
    const attrs = Object.entries(n.attrs)
      .map(([k, v]) => ` ${k}="${escapeAttr(v)}"`)
      .join("");
    out += VOID.has(n.tag)
      ? `<${n.tag}${attrs}/>`
      : `<${n.tag}${attrs}>${serializeXhtml(n.children)}</${n.tag}>`;
  }
  return out;
}

/** Elements with nothing in them are dropped (left behind by flattening and broken markup). */
const EMPTY_DROPS = new Set([
  "div",
  "span",
  "p",
  "a",
  "b",
  "i",
  "em",
  "strong",
  "u",
  "s",
  "small",
  "mark",
  "sub",
  "sup",
  "code",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

/** Collapse whitespace-only runs and drop empty wrappers left behind by flattening. */
function tidy(nodes: SNode[]): SNode[] {
  const out: SNode[] = [];
  for (const n of nodes) {
    if (n.type === "text") {
      out.push(n);
      continue;
    }
    n.children = tidy(n.children);
    const empty = n.children.every((c) => c.type === "text" && !c.value.trim());
    // An empty element with an id may be a link target (a footnote anchor): keep it.
    if (empty && n.attrs.id === undefined && EMPTY_DROPS.has(n.tag)) {
      if (n.children.length) out.push({ type: "text", value: " " });
      continue;
    }
    out.push(n);
  }
  return out;
}

const PHRASING = new Set([
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "br",
  "cite",
  "code",
  "del",
  "dfn",
  "em",
  "i",
  "img",
  "ins",
  "kbd",
  "mark",
  "q",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
  "wbr",
]);
/** Elements whose content must be phrasing only. */
const PHRASING_ONLY = new Set(
  [...PHRASING, "p", "h1", "h2", "h3", "h4", "h5", "h6", "pre", "dt", "summary", "caption"].filter(
    (t) => t !== "a" && t !== "del" && t !== "ins",
  ),
);
/** Elements valid only inside a specific parent, with the wrapper to add otherwise. */
const NEEDS_PARENT: Record<string, { parents: string[]; wrap: string }> = {
  li: { parents: ["ul", "ol"], wrap: "ul" },
  dt: { parents: ["dl"], wrap: "dl" },
  dd: { parents: ["dl"], wrap: "dl" },
  figcaption: { parents: ["figure"], wrap: "figure" },
  summary: { parents: ["details"], wrap: "details" },
};

/**
 * Repair content-model problems the HTML parser allows but XHTML validators
 * reject: block content inside phrasing elements (the block-level parent
 * becomes a div; an inline wrapper is dropped), and list items, dt/dd and
 * captions outside their required parents.
 */
function fixContentModel(nodes: SNode[], parent: string | null, phrasingOnly: boolean): SNode[] {
  const out: SNode[] = [];
  for (const n of nodes) {
    if (n.type === "text") {
      out.push(n);
      continue;
    }
    const isBlock = !PHRASING.has(n.tag);
    if (phrasingOnly && isBlock) {
      // Block inside phrasing context: keep only its contents.
      out.push(...fixContentModel(n.children, parent, true));
      continue;
    }
    const containsBlock = (c: SNode[]): boolean =>
      c.some((x) => x.type === "el" && (!PHRASING.has(x.tag) || containsBlock(x.children)));
    if (PHRASING_ONLY.has(n.tag) && containsBlock(n.children)) {
      if (PHRASING.has(n.tag)) {
        // Inline wrapper around blocks (e.g. <b><p>..</p></b>): drop the wrapper.
        out.push(...fixContentModel(n.children, parent, phrasingOnly));
        continue;
      }
      n.tag = "div";
    }
    const rule = NEEDS_PARENT[n.tag];
    if (rule && !rule.parents.includes(parent ?? "")) {
      const prev = out.at(-1);
      const fixed = {
        ...n,
        children: fixContentModel(n.children, n.tag, PHRASING_ONLY.has(n.tag)),
      };
      if (prev && prev.type === "el" && prev.tag === rule.wrap && prev.attrs["data-wrap"] === "1")
        prev.children.push(fixed);
      else out.push({ type: "el", tag: rule.wrap, attrs: { "data-wrap": "1" }, children: [fixed] });
      continue;
    }
    n.children = fixContentModel(
      n.children,
      n.tag,
      PHRASING_ONLY.has(n.tag) || (phrasingOnly && PHRASING.has(n.tag)),
    );
    out.push(n);
  }
  return out;
}

function stripEmojiNodes(nodes: SNode[]): void {
  for (const n of nodes) {
    if (n.type === "text") n.value = stripEmoji(n.value, { trim: false });
    else stripEmojiNodes(n.children);
  }
}

// One emoji as the reader sees it: a flag, a keycap, or a pictograph with
// its skin-tone modifiers, variation selectors and ZWJ-joined parts.
const EMOJI =
  /\p{Regional_Indicator}{1,2}|[#*0-9]\uFE0F?\u20E3|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})*)*/gu;

/**
 * Remove color emoji, which Kindle fonts don't have (they show as empty
 * boxes). Symbols that render as plain text by default (⬇, ☀, ©), which
 * e-reader fonts do carry, stay, minus their invisible emoji selector.
 */
export function stripEmoji(text: string, opts: { trim?: boolean } = {}): string {
  const out = text
    .replace(EMOJI, (m) => {
      const base = String.fromCodePoint(m.codePointAt(0)!);
      const simple =
        !/\p{Emoji_Presentation}/u.test(base) && !/\u200D|\u20E3|\p{Emoji_Modifier}/u.test(m);
      return simple ? m.replaceAll("\uFE0F", "") : "";
    })
    .replaceAll("\uFE0F", "")
    .replace(/ {2,}/g, " ");
  return opts.trim === false ? out : out.trim();
}

const HEADING = /^h([1-6])$/;

function textOf(n: SNode): string {
  return n.type === "text" ? n.value : n.children.map(textOf).join("");
}

const comparable = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * Remove the first heading when it only repeats the title. Only the start
 * of the content is looked at: the heading must come before any text.
 */
function dropRepeatedTitle(nodes: SNode[], title: string): boolean {
  const want = comparable(title);
  if (!want) return false;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.type === "text") {
      if (n.value.trim()) return true;
      continue;
    }
    if (HEADING.test(n.tag)) {
      if (comparable(textOf(n)) === want) nodes.splice(i, 1);
      return true;
    }
    if (n.tag === "img" || n.tag === "figure" || n.tag === "hr") continue;
    if (dropRepeatedTitle(n.children, title)) return true;
  }
  return false;
}

/** Shift every heading down so the highest one becomes h{top}. */
function demoteHeadings(nodes: SNode[], top: number): void {
  let highest = 7;
  const find = (list: SNode[]) => {
    for (const n of list) {
      if (n.type !== "el") continue;
      const m = HEADING.exec(n.tag);
      if (m) highest = Math.min(highest, Number(m[1]));
      find(n.children);
    }
  };
  find(nodes);
  const shift = top - highest;
  if (highest === 7 || shift <= 0) return;
  const apply = (list: SNode[]) => {
    for (const n of list) {
      if (n.type !== "el") continue;
      const m = HEADING.exec(n.tag);
      if (m) n.tag = `h${Math.min(6, Number(m[1]) + shift)}`;
      apply(n.children);
    }
  };
  apply(nodes);
}

function stripWrapMarkers(nodes: SNode[]): void {
  for (const n of nodes) {
    if (n.type !== "el") continue;
    delete n.attrs["data-wrap"];
    stripWrapMarkers(n.children);
  }
}

/** Sanitize an HTML document or fragment into an XHTML body fragment. */
export function sanitizeHtml(html: string, opts: SanitizeOptions = {}): string {
  const doc = parse(html);
  const htmlEl = doc.childNodes.find((n): n is P5Element => "tagName" in n && n.tagName === "html");
  const body = htmlEl?.childNodes.find(
    (n): n is P5Element => "tagName" in n && n.tagName === "body",
  );
  const nodes = normalizeImages(toSNodes(body ? body.childNodes : []));
  const cleaned = fixContentModel(
    tidy(clean(nodes, { ...opts, trackerHosts: opts.trackerHosts ?? DEFAULT_TRACKER_HOSTS })),
    "body",
    false,
  );
  stripWrapMarkers(cleaned);
  if (opts.title) dropRepeatedTitle(cleaned, opts.title);
  if (opts.topHeading) demoteHeadings(cleaned, opts.topHeading);
  fixInPageLinks(cleaned);
  if (opts.stripEmoji) stripEmojiNodes(cleaned);
  return serializeXhtml(cleaned)
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Collect the image references in HTML (absolute http(s) URLs and cid:). */
export function imageRefs(html: string, baseUrl?: string): string[] {
  const refs = new Set<string>();
  const visit = (nodes: SNode[]) => {
    for (const n of nodes) {
      if (n.type !== "el" || DROP_WITH_CONTENT.has(n.tag)) continue;
      if (n.tag === "img") {
        const src = n.attrs.src?.trim() ?? "";
        const ref = src.toLowerCase().startsWith("cid:")
          ? src
          : safeUrl(src, baseUrl, ["http:", "https:"]);
        if (ref && !isTrackingPixel(n.attrs, ref, DEFAULT_TRACKER_HOSTS)) refs.add(ref);
      }
      visit(n.children);
    }
  };
  visit(normalizeImages(toSNodes(parse(html).childNodes)));
  return [...refs];
}
