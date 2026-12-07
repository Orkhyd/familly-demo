import type { BunPlugin } from "bun";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { APP_CSP } from "../src/security.ts";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "dist-demo");
const base = process.env.DEMO_BASE ?? "/";

if (base !== "/") {
  console.error(`demo:build: DEMO_BASE must be "/" (got "${base}"): the demo is served from the root of its domain.`);
  process.exit(1);
}

const stub = (name: string) => join(ROOT, "demo/stubs", name);
const ALIASES: Record<string, string> = {
  "bun:sqlite": join(ROOT, "demo/kit/sqlite.ts"),
  "node:fs": stub("node-fs.ts"),
  "node:path": stub("node-path.ts"),
  "node:crypto": stub("node-crypto.ts"),
  "node:net": stub("node-net.ts"),
  "node:os": stub("node-os.ts"),
  "web-push": stub("web-push.ts"),
};

const aliases: BunPlugin = {
  name: "familly-demo-aliases",
  setup(build) {
    build.onResolve({ filter: /^(bun:sqlite|node:(fs|path|crypto|net|os)|web-push)$/ }, (args) => ({ path: ALIASES[args.path]! }));
  },
};

async function bundle(entry: string, name: string): Promise<void> {
  const result = await Bun.build({
    entrypoints: [join(ROOT, entry)],
    outdir: OUT,
    naming: name,
    target: "browser",
    format: "esm",
    minify: true,
    plugins: [aliases],
  });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
}

function demoIndex(html: string): string {
  const csp = APP_CSP.split("; ")
    .filter((directive) => !directive.startsWith("frame-ancestors"))
    .join("; ");
  const edits: [string, string][] = [
    ['<script src="/app.js" defer></script>', '<script type="module" src="/demo.js"></script>'],
    ['<meta charset="utf-8" />', `<meta charset="utf-8" />\n  <meta http-equiv="Content-Security-Policy" content="${csp}" />`],
    ['<link rel="stylesheet" href="/style.css" />', '<link rel="stylesheet" href="/style.css" />\n  <link rel="stylesheet" href="/demo.css" />'],
  ];
  let out = html;
  for (const [from, to] of edits) {
    if (!out.includes(from)) throw new Error(`demo:build: public/index.html no longer contains ${from}`);
    out = out.replace(from, to);
  }
  return out;
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, "vendor"), { recursive: true });

await bundle("demo/main.ts", "demo.js");
await bundle("demo/sw.ts", "sw.js");

cpSync(join(ROOT, "public"), OUT, { recursive: true, filter: (src) => !src.endsWith("/public/sw.js") });
writeFileSync(join(OUT, "index.html"), demoIndex(readFileSync(join(ROOT, "public/index.html"), "utf8")));
cpSync(join(ROOT, "demo/demo.css"), join(OUT, "demo.css"));

const modules = join(ROOT, "node_modules");
const copies: [string, string][] = [
  ["fullcalendar/index.global.min.js", "vendor/fullcalendar.js"],
  ["@fullcalendar/core/locales/fr.global.min.js", "vendor/fullcalendar-fr.js"],
  ["sql.js/dist/sql-wasm.wasm", "sql-wasm.wasm"],
];
for (const [from, to] of copies) {
  const source = join(modules, from);
  if (!existsSync(source)) throw new Error(`demo:build: missing ${from}, run bun install`);
  cpSync(source, join(OUT, to));
}

console.log(`demo:build: ${OUT}`);
