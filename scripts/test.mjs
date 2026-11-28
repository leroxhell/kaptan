import { build } from "esbuild";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";

const output = await mkdtemp(join(tmpdir(), "kaptan-tests-"));
try {
  const tests = (await readdir(resolve("tests"))).filter((file) => file.endsWith(".test.ts"));
  await build({ entryPoints: tests.map((file) => resolve("tests", file)), outdir: output, bundle: true, platform: "node", format: "esm", target: "node20", outExtension: { ".js": ".mjs" }, banner: { js: 'import { createRequire as createTestRequire } from "node:module"; const require = createTestRequire(import.meta.url);' }, define: { "import.meta.env.DEV": "false" }, logLevel: "warning" });
  const child = spawn(process.execPath, ["--test", ...tests.map((file) => join(output, file.replace(/\.ts$/, ".mjs")))], { stdio: "inherit" });
  process.exitCode = await new Promise((resolve, reject) => { child.once("error", reject); child.once("exit", (code) => resolve(code ?? 1)); });
} finally {
  await rm(output, { recursive: true, force: true });
}
