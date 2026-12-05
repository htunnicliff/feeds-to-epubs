/**
 * Build EPUBs from the test fixtures and validate them with epubcheck.
 * Needs Java and EPUBCHECK_JAR (path to epubcheck.jar). Run: `vp run epubcheck`.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildEdition } from "../src/core/epub/build.ts";
import { fixtureEditions } from "../test/fixtures/editions.ts";

const jar = process.env.EPUBCHECK_JAR;
if (!jar) {
  process.stderr.write("EPUBCHECK_JAR is not set (path to epubcheck.jar)\n");
  process.exit(2);
}
const out = mkdtempSync(path.join(tmpdir(), "epubcheck-"));
let failed = 0;
for (const { name, options } of fixtureEditions()) {
  for (const epub of buildEdition(options)) {
    const file = path.join(out, `${name}-${epub.filename}`);
    writeFileSync(file, epub.bytes);
    const result = spawnSync("java", ["-jar", jar, "--failonwarnings", file], { encoding: "utf8" });
    process.stdout.write(`${path.basename(file)}: ${result.status === 0 ? "ok" : "FAILED"}\n`);
    if (result.status !== 0) {
      failed++;
      process.stdout.write(result.stdout + result.stderr);
    }
  }
}
process.exit(failed ? 1 : 0);
