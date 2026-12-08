import { createHash, randomUUID } from "node:crypto";
import type { Epub, Item, ItemAsset } from "../../plugins/types.ts";
import { escapeAttr, escapeXml, sanitizeHtml, stripEmoji } from "../sanitize.ts";
import { createZip } from "./zip.ts";
import { STYLES } from "./styles.ts";

export interface EditionSection {
  /** Usually the source instance's name. */
  title: string;
  items: Item[];
}

export interface BuildEditionOptions {
  /** Edition name, e.g. "Morning newsletters". */
  name: string;
  date: Date;
  /** IANA zone for the date in the title. Default UTC. */
  timeZone?: string;
  language?: string;
  sections: EditionSection[];
  /** Split into volumes so each EPUB stays under this many bytes. */
  maxBytes?: number;
  /** Add the time to the title, for a second edition on the same day. */
  withTime?: boolean;
  /** Remove color emoji from titles and text (for readers without emoji fonts, i.e. Kindle). */
  stripEmoji?: boolean;
  /**
   * Issue number in the edition's series. Every book is marked as part of
   * one series named after the edition (EPUB 3 collection and calibre
   * metadata), with this as its position.
   */
  issue?: number;
  /**
   * A link that sends the next edition when opened. The book ends with a
   * page that holds it (on the last volume only, when split).
   */
  nextUrl?: string;
  /** Cover image (see cover.ts), on every volume. */
  cover?: { data: Uint8Array; mime: "image/png" | "image/jpeg" };
}

const IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
};

/** `2026-12-05 08:00` in the given zone. */
export function formatStamp(date: Date, timeZone = "UTC"): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  };
}

export function slugify(s: string): string {
  return (
    s
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "edition"
  );
}

const ORDINAL_SUFFIX: Record<string, string> = { one: "st", two: "nd", few: "rd", other: "th" };
const ordinals = new Intl.PluralRules("en", { type: "ordinal" });

/** A long date in the edition's time zone: "Saturday, the 5th of December, 2026". */
export function longDate(date: Date, timeZone = "UTC"): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  const day = Number(parts.day);
  const ordinal = `${day}${ORDINAL_SUFFIX[ordinals.select(day)] ?? "th"}`;
  return `${parts.weekday}, the ${ordinal} of ${parts.month}, ${parts.year}`;
}

/**
 * The edition title: "Morning reading for Saturday, the 5th of December, 2026",
 * plus " at 21:27" when `withTime` (a second edition the same day).
 */
export function editionTitle(
  name: string,
  date: Date,
  timeZone?: string,
  withTime = false,
): string {
  const title = `${name} for ${longDate(date, timeZone)}`;
  return withTime ? `${title} at ${formatStamp(date, timeZone).time}` : title;
}

interface PreparedChapter {
  file: string;
  id: string;
  item: Item;
  sectionIndex: number;
  body: string;
  images: { path: string; mime: string; data: Uint8Array }[];
  size: number;
  /** Estimated reading time, in whole minutes (at least 1). */
  minutes: number;
}

/** Words per minute for reading-time estimates: a typical adult silent-reading pace. */
export const WORDS_PER_MINUTE = 230;

/** Reading time for an XHTML fragment, in whole minutes (at least 1). */
export function readingMinutes(xhtml: string): number {
  const text = xhtml
    .replace(/<[^>]*>/g, " ")
    .replace(/&[#\w]+;/g, " ")
    .trim();
  const words = text ? text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length : 0;
  return Math.max(1, Math.round(words / WORDS_PER_MINUTE));
}

/** "6 min read", or "about 1 hr 20 min of reading" style totals. */
export function formatMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m ? `${h} hr ${m} min` : `${h} hr`;
}

function assetKey(a: ItemAsset): string {
  return a.ref.trim().toLowerCase().startsWith("cid:")
    ? `cid:${a.ref.trim().slice(4).replace(/^<|>$/g, "").toLowerCase()}`
    : a.ref.trim();
}

function prepareChapter(
  item: Item,
  sectionIndex: number,
  n: number,
  noEmoji = false,
): PreparedChapter {
  const byRef = new Map<string, ItemAsset>();
  for (const a of item.assets)
    if (a.data && IMAGE_TYPES[a.mime.toLowerCase()]) byRef.set(assetKey(a), a);
  const images = new Map<string, { path: string; mime: string; data: Uint8Array }>();
  const body = sanitizeHtml(item.html, {
    baseUrl: item.url,
    stripEmoji: noEmoji,
    // The chapter shows the title as h2; the article's own headings go under it.
    title: item.title,
    topHeading: 3,
    resolveImage: (ref) => {
      const key = ref.toLowerCase().startsWith("cid:")
        ? `cid:${ref.slice(4).replace(/^<|>$/g, "").toLowerCase()}`
        : ref;
      const asset = byRef.get(key);
      if (!asset?.data) return null;
      const hash = createHash("sha256").update(asset.data).digest("hex").slice(0, 16);
      const path = `images/${hash}.${IMAGE_TYPES[asset.mime.toLowerCase()]}`;
      images.set(path, {
        path,
        mime: asset.mime.toLowerCase() === "image/jpg" ? "image/jpeg" : asset.mime.toLowerCase(),
        data: asset.data,
      });
      return `../${path}`;
    },
  });
  const id = `c${String(n).padStart(4, "0")}`;
  const imgs = [...images.values()];
  return {
    file: `text/${id}.xhtml`,
    id,
    item,
    sectionIndex,
    body,
    images: imgs,
    size: Buffer.byteLength(body) + imgs.reduce((s, i) => s + i.data.byteLength, 0),
    minutes: readingMinutes(body),
  };
}

function xhtmlPage(title: string, lang: string, body: string, cssHref: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="${escapeAttr(lang)}" xml:lang="${escapeAttr(lang)}">
<head>
<meta charset="UTF-8"/>
<title>${escapeXml(title)}</title>
<link rel="stylesheet" type="text/css" href="${cssHref}"/>
</head>
<body>
${body}
</body>
</html>
`;
}

function chapterXhtml(ch: PreparedChapter, lang: string, timeZone: string | undefined): string {
  const { item } = ch;
  const stamp = formatStamp(new Date(item.publishedAt), timeZone);
  const meta = [
    item.author ? escapeXml(item.author) : null,
    escapeXml(stamp.date),
    `${formatMinutes(ch.minutes)} read`,
  ]
    .filter(Boolean)
    .join(" · ");
  const link =
    item.url && /^https?:/i.test(item.url)
      ? ` · <a href="${escapeAttr(item.url)}">Original</a>`
      : "";
  return xhtmlPage(
    item.title,
    lang,
    `<section epub:type="chapter" class="item">
<h2 class="item-title">${escapeXml(item.title)}</h2>
<p class="item-meta">${meta}${link}</p>
<div class="item-body">${ch.body}</div>
</section>`,
    "../styles.css",
  );
}

interface VolumeInput {
  title: string;
  /** "Part 1 of 3" when the edition is split into volumes. */
  part?: string;
  /** The edition has one source: no divider page, and a flat contents list. */
  single: boolean;
  /** End the book with a page linking here (see BuildEditionOptions.nextUrl). */
  nextUrl?: string;
  sections: { title: string; chapters: PreparedChapter[] }[];
}

/**
 * Series metadata: EPUB 3 `belongs-to-collection` plus calibre's
 * `calibre:series` (read by calibre, KOReader and many other readers).
 */
function seriesMeta(opts: BuildEditionOptions): string[] {
  const name = escapeXml(opts.name);
  const out = [
    `<meta property="belongs-to-collection" id="series">${name}</meta>`,
    `<meta refines="#series" property="collection-type">series</meta>`,
  ];
  if (opts.issue !== undefined)
    out.push(`<meta refines="#series" property="group-position">${opts.issue}</meta>`);
  out.push(`<meta name="calibre:series" content="${escapeAttr(opts.name)}"/>`);
  if (opts.issue !== undefined)
    out.push(`<meta name="calibre:series_index" content="${opts.issue}"/>`);
  return out;
}

/** The book's blurb (shown in Kindle's book details): every headline, capped. */
function description(sections: { title: string; chapters: PreparedChapter[] }[]): string {
  const text = `In this issue: ${sections
    .flatMap((s) => s.chapters.map((c) => c.item.title))
    .join("; ")}.`;
  return text.length > 1000 ? `${text.slice(0, 999).replace(/\s+\S*$/, "")}…` : text;
}

function buildVolume(vol: VolumeInput, opts: BuildEditionOptions, modified: Date): Uint8Array {
  const lang = opts.language ?? "en";
  const uid = `urn:uuid:${randomUUID()}`;
  const modifiedStamp = modified.toISOString().replace(/\.\d{3}Z$/, "Z");
  const files: { name: string; data: string | Uint8Array }[] = [];
  const manifest: string[] = [];
  const spine: string[] = [];

  const sectionPages = vol.sections.map((s, i) => ({
    id: `s${String(i + 1).padStart(3, "0")}`,
    ...s,
  }));

  // Title page, then an "In this issue" page with every headline.
  const subtitle = [
    longDate(opts.date, opts.timeZone) +
      (opts.withTime ? ` at ${formatStamp(opts.date, opts.timeZone).time}` : ""),
    vol.part,
  ]
    .filter(Boolean)
    .map((line) => `<p class="edition-date">${escapeXml(line!)}</p>`)
    .join("\n");
  const issueLine =
    opts.issue === undefined ? "" : `\n<p class="edition-issue">No. ${opts.issue}</p>`;
  const chapterCount = sectionPages.reduce((n, s) => n + s.chapters.length, 0);
  const totalMinutes = sectionPages.reduce(
    (n, s) => n + s.chapters.reduce((m, c) => m + c.minutes, 0),
    0,
  );
  const summary = `${chapterCount} ${chapterCount === 1 ? "article" : "articles"} · about ${formatMinutes(totalMinutes)} of reading`;
  const titleBody = `<section epub:type="titlepage" class="titlepage">
<h1>${escapeXml(opts.name)}</h1>
${subtitle}${issueLine}
<p class="edition-summary">${summary}</p>
</section>`;
  files.push({
    name: "OEBPS/title.xhtml",
    data: xhtmlPage(vol.title, lang, titleBody, "styles.css"),
  });
  manifest.push(`<item id="title" href="title.xhtml" media-type="application/xhtml+xml"/>`);
  spine.push(`<itemref idref="title"/>`);

  const contentsBody = `<section class="contents" id="contents">
<h1>In this issue</h1>
${sectionPages
  .map(
    (s) =>
      `${vol.single ? "" : `<h2 class="contents-section">${escapeXml(s.title)}</h2>\n`}<ol class="contents-list">${s.chapters
        .map(
          (c) =>
            `<li><a href="${c.file}">${escapeXml(c.item.title)}</a> <span class="contents-time">${formatMinutes(c.minutes)}</span></li>`,
        )
        .join("")}</ol>`,
  )
  .join("\n")}
</section>`;
  files.push({
    name: "OEBPS/contents.xhtml",
    data: xhtmlPage("In this issue", lang, contentsBody, "styles.css"),
  });
  manifest.push(`<item id="contents" href="contents.xhtml" media-type="application/xhtml+xml"/>`);
  spine.push(`<itemref idref="contents"/>`);

  const images = new Map<string, { mime: string; data: Uint8Array }>();
  for (const s of sectionPages) {
    if (!vol.single) addDivider(s);
    for (const ch of s.chapters) {
      files.push({ name: `OEBPS/${ch.file}`, data: chapterXhtml(ch, lang, opts.timeZone) });
      manifest.push(`<item id="${ch.id}" href="${ch.file}" media-type="application/xhtml+xml"/>`);
      spine.push(`<itemref idref="${ch.id}"/>`);
      for (const img of ch.images) images.set(img.path, img);
    }
  }
  function addDivider(s: (typeof sectionPages)[number]) {
    files.push({
      name: `OEBPS/text/${s.id}.xhtml`,
      data: xhtmlPage(
        s.title,
        lang,
        `<section epub:type="part" class="section-title"><h1>${escapeXml(s.title)}</h1></section>`,
        "../styles.css",
      ),
    });
    manifest.push(
      `<item id="${s.id}" href="text/${s.id}.xhtml" media-type="application/xhtml+xml"/>`,
    );
    spine.push(`<itemref idref="${s.id}"/>`);
  }
  if (vol.nextUrl) {
    files.push({
      name: "OEBPS/next.xhtml",
      data: xhtmlPage(
        "Next edition",
        lang,
        `<section epub:type="backmatter" class="next-issue">
<h1>That's all for this issue</h1>
<p>Finished reading? Open the link below in the Kindle's web browser and the next edition will be sent.</p>
<p class="next-link"><a href="${escapeAttr(vol.nextUrl)}">Send me the next edition</a></p>
<p class="next-note">Nothing is sent until you open it.</p>
</section>`,
        "styles.css",
      ),
    });
    manifest.push(`<item id="next" href="next.xhtml" media-type="application/xhtml+xml"/>`);
    spine.push(`<itemref idref="next"/>`);
  }
  let imgN = 0;
  for (const [path, img] of images) {
    files.push({ name: `OEBPS/${path}`, data: img.data });
    manifest.push(`<item id="img${++imgN}" href="${path}" media-type="${img.mime}"/>`);
  }

  // Where Kindle and other readers open the book the first time ("Beginning").
  const firstArticle = sectionPages[0].chapters[0].file;
  const navChapters = (s: (typeof sectionPages)[number]) =>
    s.chapters.map((c) => `<li><a href="${c.file}">${escapeXml(c.item.title)}</a></li>`).join("");
  const navList = sectionPages
    .map((s) =>
      vol.single
        ? navChapters(s)
        : `<li><a href="text/${s.id}.xhtml">${escapeXml(s.title)}</a><ol>${navChapters(s)}</ol></li>`,
    )
    .join("\n");
  const nav = xhtmlPage(
    "Contents",
    lang,
    `<nav epub:type="toc" id="toc"><h1>Contents</h1><ol>
<li><a href="title.xhtml">${escapeXml(vol.title)}</a></li>
${navList}${vol.nextUrl ? `\n<li><a href="next.xhtml">Next edition</a></li>` : ""}
</ol></nav>
<nav epub:type="landmarks" id="landmarks" hidden="hidden"><h1>Landmarks</h1><ol>
<li><a epub:type="titlepage" href="title.xhtml">Title page</a></li>
<li><a epub:type="toc" href="contents.xhtml">In this issue</a></li>
<li><a epub:type="bodymatter" href="${firstArticle}">Start reading</a></li>
</ol></nav>`,
    "styles.css",
  );
  files.push({ name: "OEBPS/nav.xhtml", data: nav });
  manifest.push(
    `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>`,
  );

  // NCX for older readers (and Kindle conversion).
  let play = 0;
  const point = (label: string, src: string, inner = "") =>
    `<navPoint id="np${++play}" playOrder="${play}"><navLabel><text>${escapeXml(label)}</text></navLabel><content src="${src}"/>${inner}</navPoint>`;
  const ncxPoints = [
    point(vol.title, "title.xhtml"),
    ...sectionPages.map((s) => {
      if (vol.single) return s.chapters.map((c) => point(c.item.title, c.file)).join("\n");
      const label = s.title;
      const outer = ++play;
      const inner = s.chapters.map((c) => point(c.item.title, c.file)).join("");
      return `<navPoint id="np${outer}" playOrder="${outer}"><navLabel><text>${escapeXml(label)}</text></navLabel><content src="text/${s.id}.xhtml"/>${inner}</navPoint>`;
    }),
    ...(vol.nextUrl ? [point("Next edition", "next.xhtml")] : []),
  ].join("\n");
  files.push({
    name: "OEBPS/toc.ncx",
    data: `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="${uid}"/></head>
<docTitle><text>${escapeXml(vol.title)}</text></docTitle>
<navMap>
${ncxPoints}
</navMap>
</ncx>
`,
  });
  manifest.push(`<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>`);

  if (opts.cover) {
    const ext = opts.cover.mime === "image/png" ? "png" : "jpg";
    files.push({ name: `OEBPS/images/cover.${ext}`, data: opts.cover.data });
    manifest.push(
      `<item id="cover-image" href="images/cover.${ext}" media-type="${opts.cover.mime}" properties="cover-image"/>`,
    );
  }

  files.push({ name: "OEBPS/styles.css", data: STYLES });
  manifest.push(`<item id="css" href="styles.css" media-type="text/css"/>`);

  const stamp = formatStamp(opts.date, opts.timeZone);
  const opf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="${escapeAttr(lang)}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">${uid}</dc:identifier>
<dc:title>${escapeXml(vol.title)}</dc:title>
<dc:language>${escapeXml(lang)}</dc:language>
<dc:creator>Feeds to EPUBs</dc:creator>
<dc:date>${stamp.date}</dc:date>
<dc:description>${escapeXml(description(sectionPages))}</dc:description>
<meta property="dcterms:modified">${modifiedStamp}</meta>
${seriesMeta(opts).join("\n")}${opts.cover ? `\n<meta name="cover" content="cover-image"/>` : ""}
</metadata>
<manifest>
${manifest.join("\n")}
</manifest>
<spine toc="ncx">
${spine.join("\n")}
</spine>
<guide>
<reference type="title-page" title="Title page" href="title.xhtml"/>
<reference type="toc" title="In this issue" href="contents.xhtml"/>
<reference type="text" title="Start reading" href="${firstArticle}"/>
</guide>
</package>
`;
  return createZip(
    [
      { name: "mimetype", data: "application/epub+zip", store: true },
      {
        name: "META-INF/container.xml",
        data: `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`,
      },
      { name: "OEBPS/content.opf", data: opf },
      ...files,
    ],
    modified,
  );
}

function groupSections(
  chapters: PreparedChapter[],
  sections: EditionSection[],
): VolumeInput["sections"] {
  const out: VolumeInput["sections"] = [];
  for (const ch of chapters) {
    const last = out.at(-1);
    if (
      last &&
      last.title === sections[ch.sectionIndex].title &&
      last.chapters[0].sectionIndex === ch.sectionIndex
    )
      last.chapters.push(ch);
    else out.push({ title: sections[ch.sectionIndex].title, chapters: [ch] });
  }
  return out;
}

export class EpubTooLargeError extends Error {
  override name = "EpubTooLargeError";
}

/**
 * Build an edition: sanitize every item, group chapters by source, and
 * split into volumes when the result would exceed `maxBytes`.
 */
/** Titles, names and authors without emoji; chapter text is handled by the sanitizer. */
function withoutEmoji(opts: BuildEditionOptions): BuildEditionOptions {
  return {
    ...opts,
    name: stripEmoji(opts.name) || opts.name,
    sections: opts.sections.map((s) => ({
      ...s,
      title: stripEmoji(s.title) || s.title,
      items: s.items.map((i) => ({
        ...i,
        title: stripEmoji(i.title) || "Untitled",
        ...(i.author === undefined ? {} : { author: stripEmoji(i.author) }),
      })),
    })),
  };
}

export function buildEdition(input: BuildEditionOptions): Epub[] {
  const opts = input.stripEmoji ? withoutEmoji(input) : input;
  const modified = new Date();
  const sections = opts.sections.filter((s) => s.items.length > 0);
  let n = 0;
  const chapters = sections.flatMap((s, si) =>
    s.items.map((item) => prepareChapter(item, si, ++n, opts.stripEmoji)),
  );
  if (chapters.length === 0) return [];
  const baseTitle = editionTitle(opts.name, opts.date, opts.timeZone, opts.withTime);
  const single = sections.length === 1;
  const max = opts.maxBytes ?? Number.POSITIVE_INFINITY;

  // Greedy packing by estimated size, then verify by building; halve any
  // volume that still comes out too large.
  const groups: PreparedChapter[][] = [];
  let current: PreparedChapter[] = [];
  let size = 0;
  for (const ch of chapters) {
    if (current.length > 0 && size + ch.size > max * 0.9) {
      groups.push(current);
      current = [];
      size = 0;
    }
    current.push(ch);
    size += ch.size;
  }
  groups.push(current);

  const built: { chapters: PreparedChapter[]; bytes: Uint8Array }[] = [];
  const queue = [...groups];
  while (queue.length > 0) {
    const group = queue.shift()!;
    const bytes = buildVolume(
      { title: baseTitle, single, nextUrl: opts.nextUrl, sections: groupSections(group, sections) },
      opts,
      modified,
    );
    if (bytes.byteLength <= max) {
      built.push({ chapters: group, bytes });
    } else if (group.length > 1) {
      const mid = Math.ceil(group.length / 2);
      queue.unshift(group.slice(0, mid), group.slice(mid));
    } else {
      throw new EpubTooLargeError(
        `"${group[0].item.title}" alone is ${bytes.byteLength} bytes, over the ${max}-byte limit`,
      );
    }
  }
  built.sort((a, b) => chapters.indexOf(a.chapters[0]) - chapters.indexOf(b.chapters[0]));

  const stamp = formatStamp(opts.date, opts.timeZone);
  const fileBase = `${slugify(opts.name)}-${stamp.date}-${stamp.time.replace(":", "")}`;
  if (built.length === 1) {
    return [{ filename: `${fileBase}.epub`, title: baseTitle, bytes: built[0].bytes }];
  }
  // Rebuild with volume numbers in the titles.
  return built.map((v, i) => {
    const title = `${baseTitle} (${i + 1} of ${built.length})`;
    return {
      filename: `${fileBase}-${i + 1}of${built.length}.epub`,
      title,
      bytes: buildVolume(
        {
          title,
          part: `Part ${i + 1} of ${built.length}`,
          single,
          // Only the last volume ends with the link: it's sent when you're done.
          nextUrl: i === built.length - 1 ? opts.nextUrl : undefined,
          sections: groupSections(v.chapters, sections),
        },
        opts,
        modified,
      ),
      volume: i + 1,
      volumes: built.length,
    };
  });
}
