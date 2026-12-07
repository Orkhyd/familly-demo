import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..", "dist-demo");

const server = Bun.serve({
  hostname: process.env.HOST ?? "0.0.0.0",
  port: Number(process.env.PORT ?? 3002),
  async fetch(req) {
    const { pathname } = new URL(req.url);
    const path = resolve(join(ROOT, pathname.endsWith("/") ? `${pathname}index.html` : pathname));
    if (!path.startsWith(`${ROOT}/`)) return new Response("Not found", { status: 404 });
    const file = Bun.file(path);
    if (!(await file.exists())) return new Response("Not found", { status: 404 });
    return new Response(file, { headers: { "Cache-Control": "no-cache" } });
  },
});

console.log(`Demo preview on ${server.url}`);
