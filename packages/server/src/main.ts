// Entry point. Runs directly on Node 26 with type stripping: `node src/main.ts`.
process.stdout.write(
  JSON.stringify({ level: "info", msg: "feeds-to-epubs server starting" }) + "\n",
);
