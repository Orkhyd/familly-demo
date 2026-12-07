import { BRIDGE_MESSAGE, type BridgeReply, type BridgeRequest, replyToResponse } from "./bridge.ts";

type BridgeClient = { postMessage(message: unknown, transfer?: Transferable[]): void };

type BridgeEvent = {
  request: Request;
  clientId: string;
  waitUntil(promise: Promise<unknown>): void;
  respondWith(response: Response | Promise<Response>): void;
};

type WorkerScope = {
  location: { origin: string };
  skipWaiting(): Promise<void>;
  clients: {
    claim(): Promise<void>;
    get(id: string): Promise<BridgeClient | undefined>;
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<BridgeClient[]>;
  };
  addEventListener(type: "install" | "activate" | "fetch", listener: (event: any) => void): void;
};

const scope = self as unknown as WorkerScope;
const TIMEOUT_MS = 5000;

scope.addEventListener("install", (event: { waitUntil(promise: Promise<unknown>): void }) => {
  event.waitUntil(scope.skipWaiting());
});

scope.addEventListener("activate", (event: { waitUntil(promise: Promise<unknown>): void }) => {
  event.waitUntil(scope.clients.claim());
});

async function pickClient(clientId: string): Promise<BridgeClient | undefined> {
  const own = clientId ? await scope.clients.get(clientId) : undefined;
  if (own) return own;
  return (await scope.clients.matchAll({ type: "window", includeUncontrolled: true }))[0];
}

async function bridge(event: BridgeEvent): Promise<Response> {
  const unavailable = () => new Response("Démo indisponible", { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  const client = await pickClient(event.clientId);
  if (!client) return unavailable();
  const channel = new MessageChannel();
  const answer = new Promise<BridgeReply | null>((resolve) => {
    channel.port1.onmessage = (message) => resolve(message.data as BridgeReply);
    setTimeout(() => resolve(null), TIMEOUT_MS);
  });
  const request: BridgeRequest = {
    type: BRIDGE_MESSAGE,
    url: event.request.url,
    method: event.request.method,
    headers: [...event.request.headers.entries()],
  };
  client.postMessage(request, [channel.port2]);
  const reply = await answer;
  channel.port1.close();
  return reply ? replyToResponse(reply) : unavailable();
}

scope.addEventListener("fetch", (event: BridgeEvent) => {
  const url = new URL(event.request.url);
  const readOnly = event.request.method === "GET" || event.request.method === "HEAD";
  if (url.origin !== scope.location.origin || !url.pathname.startsWith("/api/") || !readOnly) return;
  event.respondWith(bridge(event));
});
