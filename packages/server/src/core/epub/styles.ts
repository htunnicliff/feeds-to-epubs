/** E-ink friendly stylesheet: no colors, no fixed fonts, generous spacing, images fit the page. */
export const STYLES = `@charset "UTF-8";
body { margin: 0 0.5em; line-height: 1.45; text-align: left; hyphens: auto; -webkit-hyphens: auto; }
h1, h2, h3, h4, h5, h6 { line-height: 1.2; page-break-after: avoid; break-after: avoid; text-align: left; }
h1 { font-size: 1.6em; margin: 1.2em 0 0.6em; }
h2 { font-size: 1.35em; margin: 1em 0 0.5em; }
h3 { font-size: 1.15em; }
p { margin: 0 0 0.8em; }
a { color: inherit; text-decoration: underline; }
img { max-width: 100%; height: auto; }
figure { margin: 1em 0; text-align: center; }
figcaption { font-size: 0.85em; font-style: italic; }
blockquote { margin: 1em 1.2em; padding-left: 0.8em; border-left: 2px solid #000; }
pre { white-space: pre-wrap; font-size: 0.85em; }
code { font-family: monospace; }
table { border-collapse: collapse; margin: 1em 0; }
th, td { border: 1px solid #000; padding: 0.2em 0.4em; vertical-align: top; }
hr { border: 0; border-top: 1px solid #000; margin: 1.5em 0; }
.titlepage { text-align: center; margin-top: 30%; }
.titlepage h1 { font-size: 2em; text-align: center; }
.edition-date { font-size: 1.1em; margin: 0 0 0.4em; }
.edition-issue { font-size: 0.9em; font-variant: small-caps; letter-spacing: 0.05em; margin-top: 1.5em; }
.edition-summary { font-size: 0.9em; font-style: italic; margin-top: 1.5em; }
.contents-time { font-size: 0.8em; font-style: italic; white-space: nowrap; }
.contents h1 { margin-top: 0; }
.contents-section { font-size: 1.1em; margin: 1.2em 0 0.4em; }
.contents-list { margin: 0; padding-left: 1.4em; }
.contents-list li { margin: 0 0 0.5em; }
.section-title { text-align: center; margin-top: 40%; page-break-before: always; break-before: page; }
.section-title h1 { text-align: center; }
.item { page-break-before: always; break-before: page; }
.item-title { margin-top: 0; }
.item-meta { font-size: 0.85em; font-style: italic; margin-bottom: 1.2em; }
.next-issue { page-break-before: always; break-before: page; text-align: center; margin-top: 30%; }
.next-issue h1 { text-align: center; }
.next-link { font-size: 1.3em; margin: 1.5em 0; }
.next-note { font-size: 0.85em; font-style: italic; }
`;
