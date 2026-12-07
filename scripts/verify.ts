const args = new Set(process.argv.slice(2));
const quiet = args.has("--quiet");
const fast = args.has("--fast");
const MAX_LINES = 40;
const root = `${import.meta.dir}/..`;

const steps: { name: string; cmd: string[] }[] = [
  { name: "tests + invariants", cmd: ["bun", "test"] },
  ...(fast ? [] : [{ name: "typecheck", cmd: ["bun", "x", "tsc", "--noEmit"] }]),
];

const env: Record<string, string | undefined> = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" };
delete env.BASE_URL;

const results = await Promise.all(
  steps.map(async (step) => {
    const started = performance.now();
    const proc = Bun.spawn(step.cmd, { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { ...step, code, output: `${out}${err}`.trim(), ms: Math.round(performance.now() - started) };
  }),
);

const failed = results.filter((r) => r.code !== 0);

for (const r of results) {
  if (quiet && r.code === 0) continue;
  console.log(`${r.code === 0 ? "ok  " : "FAIL"} ${r.name} (${r.ms} ms)`);
  if (r.code !== 0) {
    const lines = r.output.split("\n").filter((l) => !/^\(pass\)|^\s*$/.test(l));
    const shown = lines.length > MAX_LINES ? ["…", ...lines.slice(-MAX_LINES)] : lines;
    console.log(shown.map((l) => `  ${l}`).join("\n"));
  }
}

if (!quiet && failed.length === 0) console.log("verify: all green");
process.exit(failed.length === 0 ? 0 : 1);
