#!/usr/bin/env node
import { run } from "./cli.ts";
import { createHost } from "./host.ts";
import { createClackPrompter } from "./prompts/clack.ts";
import { createWrangler, findServerConfig } from "./wrangler/runner.ts";

process.exitCode = await run(process.argv.slice(2), {
  cwd: process.cwd(),
  env: process.env,
  isTTY: process.stdin.isTTY && process.stdout.isTTY,
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
  createPrompter: createClackPrompter,
  createWrangler: () =>
    createWrangler(findServerConfig(import.meta.dirname, process.cwd())),
  host: createHost(),
});
