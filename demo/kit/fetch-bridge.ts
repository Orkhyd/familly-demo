export type DemoHandler = (req: Request) => Promise<Response>;

export interface FetchTarget {
  fetch: typeof fetch;
  location: { href: string; origin: string };
}

export interface FetchBridgeOptions {
  prefix?: string;
  target?: FetchTarget;
}

function resolveUrl(input: RequestInfo | URL, base: string): URL | null {
  try {
    if (typeof input === "string") {
      return new URL(input, base);
    }
    if (input instanceof URL) {
      return input;
    }
    return new URL(input.url, base);
  } catch {
    return null;
  }
}

function errorResponse(error: unknown): Response {
  const message = error instanceof Error ? error.message : String(error);
  return new Response(JSON.stringify({ error: message }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
}

export function installFetchBridge(
  handler: DemoHandler,
  opts: FetchBridgeOptions = {},
): () => void {
  const target = opts.target ?? (globalThis as unknown as FetchTarget);
  const prefix = opts.prefix ?? "/api/";
  const original = target.fetch;
  let active = true;
  const bridged = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = active ? resolveUrl(input, target.location.href) : null;
    if (url && url.origin === target.location.origin && url.pathname.startsWith(prefix)) {
      try {
        const request =
          input instanceof Request ? new Request(input, init) : new Request(url.href, init);
        return await handler(request);
      } catch (error) {
        return errorResponse(error);
      }
    }
    return original.call(target, input, init);
  }) as typeof fetch;
  target.fetch = bridged;
  return () => {
    active = false;
    if (target.fetch === bridged) {
      target.fetch = original;
    }
  };
}
