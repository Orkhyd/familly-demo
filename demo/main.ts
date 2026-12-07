import { demoPasswords } from "./shims.ts";
import type { Database } from "bun:sqlite";
import { answerBridgeRequest, BRIDGE_MESSAGE, type BridgeRequest } from "./bridge.ts";
import { createDemoBackend, prepareDemoDb } from "./backend.ts";
import { startDemo } from "./kit/index.ts";
import { DEMO_MEMBERS, DEMO_PASSWORD } from "./seed.ts";

const CONTROL_WAIT_MS = 3000;

const passwordHash = await demoPasswords.hash(DEMO_PASSWORD);

await startDemo({
  storageKey: "familly-demo:db:v1",
  wasmUrl: "/sql-wasm.wasm",
  dbOptions: { strict: true },
  prepare: (db) => prepareDemoDb(db as unknown as Database, passwordHash),
  createHandler: (db) => createDemoBackend(db as unknown as Database),
});

function translateBanner(): void {
  const banner = document.querySelector("[data-demo-banner]");
  const text = banner?.querySelector("span");
  const reset = banner?.querySelector("[data-demo-reset]");
  if (text) text.textContent = "Démo : tout reste dans ton navigateur";
  if (reset) reset.textContent = "Réinitialiser";
}

function answerFromWorker(event: MessageEvent): void {
  const request = event.data as BridgeRequest | null;
  const port = event.ports[0];
  if (request?.type !== BRIDGE_MESSAGE || !port) return;
  answerBridgeRequest(request, (input, init) => fetch(input, init))
    .then((reply) => port.postMessage(reply, [reply.body]))
    .catch(() => port.postMessage({ status: 500, headers: [], body: new ArrayBuffer(0) }));
}

async function connectWorker(): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  navigator.serviceWorker.addEventListener("message", answerFromWorker);
  try {
    await navigator.serviceWorker.register("/sw.js");
    if (navigator.serviceWorker.controller) return;
    await Promise.race([
      new Promise<void>((resolve) => navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), { once: true })),
      new Promise<void>((resolve) => setTimeout(resolve, CONTROL_WAIT_MS)),
    ]);
  } catch {
    return;
  }
}

function addLoginHelp(): void {
  const form = document.querySelector<HTMLFormElement>("#login-form");
  if (!form) return;
  const help = document.createElement("div");
  help.className = "demo-login-help";
  const text = document.createElement("p");
  text.append("Démo : choisis un membre de la famille, le mot de passe est ");
  const code = document.createElement("code");
  code.textContent = DEMO_PASSWORD;
  text.append(code, ".");
  const list = document.createElement("div");
  list.className = "demo-login-members";
  for (const member of DEMO_MEMBERS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn small";
    button.textContent = member.name;
    button.title = member.email;
    button.addEventListener("click", () => {
      form.querySelector<HTMLInputElement>("input[name=email]")!.value = member.email;
      form.querySelector<HTMLInputElement>("input[name=password]")!.value = DEMO_PASSWORD;
      form.querySelector<HTMLButtonElement>("button[type=submit]")?.focus();
    });
    list.append(button);
  }
  help.append(text, list);
  form.after(help);
}

function loadApp(): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "/app.js";
    script.addEventListener("load", () => resolve());
    script.addEventListener("error", () => reject(new Error("app.js")));
    document.body.append(script);
  });
}

translateBanner();
await connectWorker();
addLoginHelp();
await loadApp();
