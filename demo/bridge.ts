export const BRIDGE_MESSAGE = "familly-demo-fetch";

export type BridgeRequest = {
  type: typeof BRIDGE_MESSAGE;
  url: string;
  method: string;
  headers: [string, string][];
};

export type BridgeReply = {
  status: number;
  headers: [string, string][];
  body: ArrayBuffer;
};

const NULL_BODY = new Set([101, 204, 205, 304]);

export function replyToResponse(reply: BridgeReply): Response {
  const body = NULL_BODY.has(reply.status) ? null : reply.body;
  return new Response(body, { status: reply.status, headers: reply.headers });
}

export async function answerBridgeRequest(request: BridgeRequest, run: (input: string, init?: RequestInit) => Promise<Response>): Promise<BridgeReply> {
  const res = await run(request.url, { method: request.method, headers: request.headers });
  const body = await res.arrayBuffer();
  return { status: res.status, headers: [...res.headers.entries()], body };
}
