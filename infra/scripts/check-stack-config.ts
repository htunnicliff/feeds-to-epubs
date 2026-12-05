// Fails when a committed Pulumi stack file holds secrets or the identifiers
// kept out of the public repo (#49). Run with `vp run check:stack-config`.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { stackFileProblems } from "../env.ts";

const files = execFileSync("git", ["ls-files", "infra/Pulumi.*.yaml"], { encoding: "utf8" })
  .split("\n")
  .filter((f) => f && f !== "infra/Pulumi.yaml");

let failed = false;
for (const file of files) {
  for (const problem of stackFileProblems(readFileSync(file, "utf8"))) {
    process.stderr.write(`${file} ${problem}\n`);
    failed = true;
  }
}
if (failed) process.exit(1);
process.stdout.write(`Stack config clean (${files.join(", ") || "no stack files"})\n`);
