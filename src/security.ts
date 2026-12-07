import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

/** Constant-time string comparison (different lengths are rejected without leaking where they differ). */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// --- rate limiting ---------------------------------------------------------

/**
 * Fixed-window counters kept in memory (one process, a family-sized audience).
 * `hit` records one attempt; `blocked` says whether the key has used up its budget.
 */
export function createRateLimiter(limit: number, windowMs: number, maxKeys = 10_000) {
  const hits = new Map<string, { count: number; reset: number }>();

  function entry(key: string, now: number) {
    const e = hits.get(key);
    if (e && e.reset > now) return e;
    if (e) hits.delete(key);
    return null;
  }

  return {
    blocked(key: string, now = Date.now()): boolean {
      return (entry(key, now)?.count ?? 0) >= limit;
    },
    hit(key: string, now = Date.now()) {
      const e = entry(key, now);
      if (e) e.count++;
      else {
        if (hits.size >= maxKeys) {
          // Drop expired windows first, then the oldest keys.
          for (const [k, v] of hits) if (v.reset <= now) hits.delete(k);
          while (hits.size >= maxKeys) hits.delete(hits.keys().next().value!);
        }
        hits.set(key, { count: 1, reset: now + windowMs });
      }
    },
    reset(key: string) {
      hits.delete(key);
    },
    /** Seconds until the key's window ends (for Retry-After). */
    retryAfter(key: string, now = Date.now()): number {
      const e = entry(key, now);
      return e ? Math.max(1, Math.ceil((e.reset - now) / 1000)) : 0;
    },
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;

// --- client address --------------------------------------------------------

/** Loopback, RFC 1918, CGNAT, link-local, ULA and other non-public addresses. */
export function isPrivateIp(ip: string): boolean {
  let addr = ip.trim().toLowerCase();
  if (addr.startsWith("::ffff:")) addr = addr.slice(7); // IPv4-mapped IPv6
  const v = isIP(addr);
  if (v === 4) {
    const [a, b] = addr.split(".").map(Number) as [number, number];
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (v === 6) {
    return addr === "::" || addr === "::1" || /^f[cd]/.test(addr) || /^fe[89ab]/.test(addr) || addr.startsWith("ff");
  }
  return true; // not an address at all: treat as untrusted/private
}

/**
 * The client's address. The app sits behind a reverse proxy (Pangolin/Newt) that reaches it from a
 * private address, so only then is the last X-Forwarded-For hop (the one that proxy appended) trusted.
 */
export function clientIp(req: Request, peer: string | null | undefined): string {
  const remote = peer ?? "unknown";
  if (peer && !isPrivateIp(peer)) return remote;
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const hops = xff.split(",").map((s) => s.trim()).filter(Boolean);
    const last = hops[hops.length - 1];
    if (last && isIP(last.replace(/^::ffff:/, ""))) return last;
  }
  const real = req.headers.get("x-real-ip")?.trim();
  if (real && isIP(real)) return real;
  return remote;
}

// --- CSRF ------------------------------------------------------------------

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Cross-site request check for state-changing requests sent with the session cookie.
 * Browsers send Sec-Fetch-Site (and Origin) on every POST/PUT/DELETE; a request from another site,
 * including a sibling subdomain, is refused. Clients that send neither (curl, tests) are not browsers
 * and can't carry a victim's cookie in a cross-site attack.
 */
export function csrfViolation(req: Request, expectedOrigin: string): string | null {
  if (SAFE_METHODS.has(req.method)) return null;
  const site = req.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return "Requête d'un autre site refusée";
  const origin = req.headers.get("origin");
  if (origin && origin !== expectedOrigin) return "Origine refusée";
  return null;
}

/** JSON APIs only take JSON bodies: a cross-site HTML form can't send application/json without CORS. */
export function contentTypeViolation(req: Request, allowMultipart: boolean): string | null {
  if (SAFE_METHODS.has(req.method)) return null;
  const length = req.headers.get("content-length");
  const hasBody = length !== null ? length !== "0" : req.headers.has("transfer-encoding") || req.body !== null;
  if (!hasBody) return null;
  const type = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type === "application/json") return null;
  if (allowMultipart && type === "multipart/form-data") return null;
  return "Content-Type non accepté";
}

// --- headers ---------------------------------------------------------------

/**
 * The app's Content-Security-Policy. Inline style attributes are used for member colours and
 * FullCalendar/pdf.js layout; scripts are all same-origin files. pdf.js needs WebAssembly and a
 * same-origin module worker; Google Fonts serves the stylesheets and fonts.
 */
export const APP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "media-src 'self' blob:",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "form-action 'self' https://accounts.google.com",
].join("; ");

/** Adds the baseline security headers, keeping any stricter ones a route already set. */
export function withSecurityHeaders(res: Response, https: boolean): Response {
  let headers = res.headers;
  const set = (k: string, v: string) => {
    if (!headers.has(k)) headers.set(k, v);
  };
  try {
    set("X-Content-Type-Options", "nosniff");
  } catch {
    // Immutable headers (e.g. Response.redirect): copy into a new response.
    res = new Response(res.body, res);
    headers = res.headers;
    set("X-Content-Type-Options", "nosniff");
  }
  set("X-Frame-Options", "DENY");
  set("Referrer-Policy", "no-referrer");
  set("Content-Security-Policy", APP_CSP);
  set("Cross-Origin-Opener-Policy", "same-origin");
  set("Permissions-Policy", "camera=(self), microphone=(), geolocation=(), payment=(), usb=()");
  if (https) set("Strict-Transport-Security", "max-age=15552000");
  return res;
}

// --- web push --------------------------------------------------------------

/** Push services used by browsers (Chrome/Android/Samsung, Firefox, Safari/iOS, Edge/Windows). */
const PUSH_HOSTS = ["fcm.googleapis.com", "android.googleapis.com", "updates.push.services.mozilla.com", "web.push.apple.com"];
const PUSH_HOST_SUFFIXES = [".push.apple.com", ".notify.windows.com"];

/** Only real browser push services, over HTTPS on the default port, never an IP literal. */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
  const host = url.hostname.toLowerCase();
  if (isIP(host.replace(/^\[|\]$/g, ""))) return false;
  return PUSH_HOSTS.includes(host) || PUSH_HOST_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length);
}

// --- file types ------------------------------------------------------------

/** The real type of a file from its first bytes, for the types the browser may display; null otherwise. */
export function sniffMime(head: Uint8Array): string | null {
  const b = head;
  const at = (i: number, ...bytes: number[]) => bytes.every((v, k) => b[i + k] === v);
  const ascii = (i: number, s: string) => at(i, ...[...s].map((c) => c.charCodeAt(0)));
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(0, "%PDF-")) return "application/pdf";
  if (ascii(4, "ftyp")) {
    const brand = String.fromCharCode(...b.slice(8, 12));
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (["heic", "heix", "hevc", "hevx", "heim", "heis"].includes(brand)) return "image/heic";
    if (brand === "mif1" || brand === "msf1") return "image/heif";
  }
  return null;
}

/** Whether a declared type and the sniffed one agree (HEIC and HEIF are the same container). */
export function sameImageFamily(declared: string, sniffed: string | null): boolean {
  if (!sniffed) return false;
  if (declared === sniffed) return true;
  const heif = new Set(["image/heic", "image/heif"]);
  return heif.has(declared) && heif.has(sniffed);
}
