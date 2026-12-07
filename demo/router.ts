export type RouteHandler = (req: any, server: any) => Response | Promise<Response>;
export type RouteValue = RouteHandler | Record<string, RouteHandler>;
export type Routes = Record<string, RouteValue>;
export type Fallback = (req: Request) => Response | Promise<Response>;

export type Cookies = { get(name: string): string | undefined };

type Compiled = {
  kind: 0 | 1 | 2;
  segments: string[];
  value: RouteValue;
  specificity: number[];
};

const fakeServer = { requestIP: () => ({ address: "127.0.0.1" }) };

function compile(path: string, value: RouteValue): Compiled {
  const segments = path.split("/").filter(Boolean);
  const wildcard = segments[segments.length - 1] === "*";
  const dynamic = segments.some((s) => s.startsWith(":"));
  const kind = wildcard ? 2 : dynamic ? 1 : 0;
  const specificity = segments.map((s) => (s === "*" ? 0 : s.startsWith(":") ? 1 : 2));
  return { kind, segments, value, specificity };
}

function compare(a: Compiled, b: Compiled): number {
  if (a.kind !== b.kind) return a.kind - b.kind;
  if (a.kind === 2) return b.segments.length - a.segments.length;
  for (let i = 0; i < Math.min(a.specificity.length, b.specificity.length); i++) {
    const diff = (b.specificity[i] ?? 0) - (a.specificity[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

function match(route: Compiled, parts: string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  const last = route.segments.length - 1;
  if (route.kind === 2) {
    if (parts.length < last) return null;
  } else if (parts.length !== route.segments.length) {
    return null;
  }
  const limit = route.kind === 2 ? last : route.segments.length;
  for (let i = 0; i < limit; i++) {
    const segment = route.segments[i]!;
    const part = parts[i]!;
    if (segment.startsWith(":")) params[segment.slice(1)] = part;
    else if (segment !== part) return null;
  }
  if (route.kind === 2) params["*"] = parts.slice(last).join("/");
  return params;
}

export function parseCookies(header: string | null): Cookies {
  const jar = new Map<string, string>();
  for (const pair of (header ?? "").split(";")) {
    const at = pair.indexOf("=");
    if (at > 0) jar.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  return { get: (name) => jar.get(name) };
}

export function createRouter(routes: Routes, fallback: Fallback) {
  const compiled = Object.entries(routes)
    .map(([path, value]) => compile(path, value))
    .sort(compare);

  return async (req: Request, cookies: Cookies = parseCookies(req.headers.get("cookie"))): Promise<Response> => {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean);
    const method = req.method === "HEAD" ? "GET" : req.method;
    for (const route of compiled) {
      const params = match(route, parts);
      if (!params) continue;
      const handler = typeof route.value === "function" ? route.value : route.value[method];
      if (!handler) continue;
      Object.defineProperties(req, {
        params: { value: params, configurable: true },
        cookies: { value: cookies, configurable: true },
      });
      return handler(req, fakeServer);
    }
    return fallback(req);
  };
}
