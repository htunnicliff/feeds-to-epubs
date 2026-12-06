import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import satori from "satori";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

/**
 * Generated covers: a typographic front page per book, rendered to a
 * grayscale-friendly PNG (black, white and a few grays, for e-ink).
 * Satori lays out and converts text to paths; resvg rasterizes the SVG.
 * Both are pure JS/WASM, so this needs no child process or native module.
 */

export interface CoverInput {
  /** Edition name, e.g. "Morning newsletters". */
  name: string;
  date: Date;
  timeZone?: string;
  /** Issue number within the edition's series. */
  issue?: number;
  /** Add the time, for a second book the same day. */
  withTime?: boolean;
  /** Sections in order; their item titles become the cover's headlines. */
  sections: { title: string; headlines: string[] }[];
}

export const COVER_WIDTH = 1280;
export const COVER_HEIGHT = 2048;

const SERIF = "Fraunces";
const SANS = "Inter";

const FONT_FILES: {
  name: string;
  pkg: string;
  weight: 400 | 600 | 700 | 900;
  style: "normal" | "italic";
}[] = [
  {
    name: SERIF,
    pkg: "@fontsource/fraunces/files/fraunces-latin-400-normal.woff",
    weight: 400,
    style: "normal",
  },
  {
    name: SERIF,
    pkg: "@fontsource/fraunces/files/fraunces-latin-400-italic.woff",
    weight: 400,
    style: "italic",
  },
  {
    name: SERIF,
    pkg: "@fontsource/fraunces/files/fraunces-latin-700-normal.woff",
    weight: 700,
    style: "normal",
  },
  {
    name: SERIF,
    pkg: "@fontsource/fraunces/files/fraunces-latin-900-normal.woff",
    weight: 900,
    style: "normal",
  },
  {
    name: SERIF,
    pkg: "@fontsource/fraunces/files/fraunces-latin-ext-400-normal.woff",
    weight: 400,
    style: "normal",
  },
  {
    name: SERIF,
    pkg: "@fontsource/fraunces/files/fraunces-latin-ext-700-normal.woff",
    weight: 700,
    style: "normal",
  },
  {
    name: SERIF,
    pkg: "@fontsource/fraunces/files/fraunces-latin-ext-900-normal.woff",
    weight: 900,
    style: "normal",
  },
  {
    name: SANS,
    pkg: "@fontsource/inter/files/inter-latin-400-normal.woff",
    weight: 400,
    style: "normal",
  },
  {
    name: SANS,
    pkg: "@fontsource/inter/files/inter-latin-600-normal.woff",
    weight: 600,
    style: "normal",
  },
  {
    name: SANS,
    pkg: "@fontsource/inter/files/inter-latin-ext-400-normal.woff",
    weight: 400,
    style: "normal",
  },
  {
    name: SANS,
    pkg: "@fontsource/inter/files/inter-latin-ext-600-normal.woff",
    weight: 600,
    style: "normal",
  },
];

type Fonts = Parameters<typeof satori>[1]["fonts"];
let ready: Promise<Fonts> | undefined;

async function load(): Promise<Fonts> {
  const wasm = await readFile(
    fileURLToPath(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm")),
  );
  await initWasm(wasm);
  return Promise.all(
    FONT_FILES.map(async (f) => ({
      name: f.name,
      weight: f.weight,
      style: f.style,
      data: await readFile(fileURLToPath(import.meta.resolve(f.pkg))),
    })),
  );
}

function setup(): Promise<Fonts> {
  ready ??= load().catch((err: unknown) => {
    ready = undefined;
    throw err;
  });
  return ready;
}

// ---- tiny element builder (satori takes React-shaped objects) ------------

type Style = Record<string, string | number>;
interface El {
  type: string;
  props: { style?: Style; children?: Child | Child[] };
}
type Child = El | string;

function h(type: string, style: Style, ...children: (Child | null | false)[]): El {
  const kids = children.filter((c): c is Child => c !== null && c !== false);
  return {
    type,
    props: {
      style: { display: "flex", boxSizing: "border-box", ...style },
      children: kids.length === 1 ? kids[0] : kids,
    },
  };
}
const div = (style: Style, ...children: (Child | null | false)[]) => h("div", style, ...children);

// ---- date parts -----------------------------------------------------------

interface DateParts {
  weekday: string;
  day: string;
  month: string;
  year: string;
  time: string;
}

function dateParts(date: Date, timeZone = "UTC"): DateParts {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .map((x) => [x.type, x.value]),
  );
  return {
    weekday: p.weekday,
    day: p.day,
    month: p.month,
    year: p.year,
    time: `${p.hour}:${p.minute}`,
  };
}

// ---- layouts --------------------------------------------------------------

/** Which design an edition gets: stable per edition name, different between editions. */
export type CoverTheme = "broadsheet" | "block" | "almanac";
export const COVER_THEMES: CoverTheme[] = ["broadsheet", "block", "almanac"];

export function coverTheme(name: string): CoverTheme {
  const n = createHash("sha256").update(name.trim().toLowerCase()).digest().readUInt32BE(0);
  return COVER_THEMES[n % COVER_THEMES.length];
}

const INK = "#000000";
const PAPER = "#ffffff";
const GRAY = "#5a5a5a";
const LIGHT = "#d0d0d0";

/** Font size for the edition name so long names still fit. */
function nameSize(name: string, max: number, min: number): number {
  const longestWord = Math.max(...name.split(/\s+/).map((w) => w.length));
  const byWord = Math.floor((COVER_WIDTH * 1.55) / Math.max(longestWord, 1));
  const byLength = Math.floor(max * Math.min(1, 14 / Math.max(name.length, 1)) ** 0.5);
  return Math.max(min, Math.min(max, byWord, byLength));
}

function headlineList(input: CoverInput, max: number, color: string, rule: string): El[] {
  const out: El[] = [];
  // Round-robin across sections so every source gets a line.
  const queues = input.sections.map((s) => ({ title: s.title, items: [...s.headlines] }));
  const picked: { section: string; headline: string }[] = [];
  while (picked.length < max && queues.some((q) => q.items.length > 0)) {
    for (const q of queues) {
      const next = q.items.shift();
      if (next !== undefined && picked.length < max)
        picked.push({ section: q.title, headline: next });
    }
  }
  for (const [i, p] of picked.entries()) {
    out.push(
      div(
        {
          flexDirection: "column",
          paddingTop: 22,
          paddingBottom: 22,
          borderTop: i === 0 ? "none" : `2px solid ${rule}`,
        },
        div(
          {
            fontFamily: SANS,
            fontWeight: 600,
            fontSize: 26,
            letterSpacing: 3,
            textTransform: "uppercase",
            color: GRAY,
            marginBottom: 6,
          },
          p.section,
        ),
        div(
          {
            fontFamily: SERIF,
            fontWeight: 400,
            fontSize: 44,
            lineHeight: 1.2,
            color,
            lineClamp: 2,
            display: "block",
          },
          p.headline,
        ),
      ),
    );
  }
  return out;
}

function storyCount(input: CoverInput): string {
  const items = input.sections.reduce((n, s) => n + s.headlines.length, 0);
  const sources = input.sections.length;
  return `${items} ${items === 1 ? "story" : "stories"} from ${sources} ${sources === 1 ? "source" : "sources"}`;
}

function issueLabel(input: CoverInput): string | null {
  return input.issue ? `No. ${input.issue}` : null;
}

function broadsheet(input: CoverInput, d: DateParts): El {
  const size = nameSize(input.name, 190, 96);
  const dateline = [
    issueLabel(input),
    `${d.weekday}, ${d.day} ${d.month} ${d.year}`,
    input.withTime ? d.time : null,
  ]
    .filter(Boolean)
    .join("  ·  ");
  return div(
    {
      width: "100%",
      height: "100%",
      flexDirection: "column",
      backgroundColor: PAPER,
      color: INK,
      paddingTop: 110,
      paddingRight: 100,
      paddingBottom: 90,
      paddingLeft: 100,
    },
    div({ height: 14, backgroundColor: INK }),
    div({ height: 4, backgroundColor: INK, marginTop: 8 }),
    div(
      {
        fontFamily: SERIF,
        fontWeight: 900,
        fontSize: size,
        lineHeight: 1.02,
        letterSpacing: -2,
        marginTop: 60,
        marginBottom: 50,
        justifyContent: "center",
        textAlign: "center",
      },
      input.name,
    ),
    div({ height: 4, backgroundColor: INK }),
    div(
      {
        fontFamily: SANS,
        fontWeight: 600,
        fontSize: 30,
        letterSpacing: 4,
        textTransform: "uppercase",
        justifyContent: "center",
        paddingTop: 22,
        paddingBottom: 22,
      },
      dateline,
    ),
    div({ height: 4, backgroundColor: INK, marginBottom: 30 }),
    div(
      { flexDirection: "column", flexGrow: 1, overflow: "hidden" },
      ...headlineList(input, 6, INK, LIGHT),
    ),
    div(
      {
        fontFamily: SERIF,
        fontStyle: "italic",
        fontSize: 34,
        color: GRAY,
        justifyContent: "center",
        marginTop: 20,
      },
      storyCount(input),
    ),
  );
}

function block(input: CoverInput, d: DateParts): El {
  const size = nameSize(input.name, 200, 100);
  return div(
    { width: "100%", height: "100%", flexDirection: "column", backgroundColor: PAPER, color: INK },
    div(
      {
        flexDirection: "column",
        justifyContent: "space-between",
        backgroundColor: INK,
        color: PAPER,
        paddingTop: 110,
        paddingRight: 100,
        paddingBottom: 90,
        paddingLeft: 100,
        height: 1100,
      },
      div(
        {
          fontFamily: SANS,
          fontWeight: 600,
          fontSize: 32,
          letterSpacing: 6,
          textTransform: "uppercase",
        },
        issueLabel(input) ?? "Edition",
      ),
      div(
        { fontFamily: SERIF, fontWeight: 900, fontSize: size, lineHeight: 1, letterSpacing: -3 },
        input.name,
      ),
      div(
        { flexDirection: "column" },
        div({ height: 6, width: 160, backgroundColor: PAPER, marginBottom: 36 }),
        div({ fontFamily: SERIF, fontStyle: "italic", fontSize: 64 }, d.weekday),
        div(
          { fontFamily: SANS, fontWeight: 400, fontSize: 44, marginTop: 8 },
          `${d.day} ${d.month} ${d.year}${input.withTime ? `, ${d.time}` : ""}`,
        ),
      ),
    ),
    div(
      {
        flexDirection: "column",
        flexGrow: 1,
        paddingTop: 50,
        paddingRight: 100,
        paddingBottom: 80,
        paddingLeft: 100,
        overflow: "hidden",
      },
      ...headlineList(input, 4, INK, LIGHT),
    ),
  );
}

function almanac(input: CoverInput, d: DateParts): El {
  const size = nameSize(input.name, 150, 84);
  return div(
    {
      width: "100%",
      height: "100%",
      flexDirection: "column",
      backgroundColor: PAPER,
      color: INK,
      border: `28px solid ${INK}`,
      paddingTop: 80,
      paddingRight: 72,
      paddingBottom: 70,
      paddingLeft: 72,
    },
    div(
      {
        justifyContent: "space-between",
        fontFamily: SANS,
        fontWeight: 600,
        fontSize: 30,
        letterSpacing: 5,
        textTransform: "uppercase",
      },
      div({}, d.month),
      div({}, issueLabel(input) ?? d.year),
    ),
    div(
      { alignItems: "flex-end", marginTop: 10 },
      div(
        { fontFamily: SERIF, fontWeight: 900, fontSize: 560, lineHeight: 0.9, letterSpacing: -20 },
        d.day,
      ),
      div(
        { flexDirection: "column", marginLeft: 40, marginBottom: 60 },
        div({ fontFamily: SERIF, fontStyle: "italic", fontSize: 72 }, d.weekday),
        div(
          { fontFamily: SANS, fontSize: 40, color: GRAY, marginTop: 6 },
          input.withTime ? `${d.year}, ${d.time}` : d.year,
        ),
      ),
    ),
    div({ height: 6, backgroundColor: INK, marginTop: 30, marginBottom: 40 }),
    div(
      { fontFamily: SERIF, fontWeight: 700, fontSize: size, lineHeight: 1.04, letterSpacing: -2 },
      input.name,
    ),
    div({ height: 2, backgroundColor: INK, marginTop: 44, marginBottom: 10 }),
    div(
      { flexDirection: "column", flexGrow: 1, overflow: "hidden" },
      ...headlineList(input, 4, INK, LIGHT),
    ),
  );
}

const LAYOUTS: Record<CoverTheme, (input: CoverInput, d: DateParts) => El> = {
  broadsheet,
  block,
  almanac,
};

/** The cover as SVG (text as paths). */
export async function renderCoverSvg(
  input: CoverInput,
  theme = coverTheme(input.name),
): Promise<string> {
  const fonts = await setup();
  const tree = LAYOUTS[theme](input, dateParts(input.date, input.timeZone));
  // satori's types want a ReactNode; the plain object shape is what it reads.
  return satori(tree, {
    width: COVER_WIDTH,
    height: COVER_HEIGHT,
    fonts,
  });
}

/** The cover as a PNG. */
export async function renderCover(input: CoverInput, theme?: CoverTheme): Promise<Uint8Array> {
  const svg = await renderCoverSvg(input, theme);
  const resvg = new Resvg(svg, { fitTo: { mode: "original" }, background: PAPER });
  try {
    return resvg.render().asPng();
  } finally {
    resvg.free();
  }
}
