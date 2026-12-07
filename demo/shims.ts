const root = globalThis as unknown as Record<string, unknown>;

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function toBase64(bytes: Uint8Array, url: boolean): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const chunk = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += BASE64[(chunk >> 18) & 63]! + BASE64[(chunk >> 12) & 63]!;
    out += i + 1 < bytes.length ? BASE64[(chunk >> 6) & 63]! : "=";
    out += i + 2 < bytes.length ? BASE64[chunk & 63]! : "=";
  }
  return url ? out.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : out;
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function describeBytes(bytes: Uint8Array): Uint8Array & { toString(encoding?: string): string } {
  return Object.assign(bytes, {
    toString(encoding?: string): string {
      if (encoding === "base64") return toBase64(bytes, false);
      if (encoding === "base64url") return toBase64(bytes, true);
      return new TextDecoder().decode(bytes);
    },
  });
}

const demoBuffer = {
  from(input: string | ArrayLike<number>, encoding?: string) {
    if (typeof input !== "string") return describeBytes(Uint8Array.from(input));
    const bytes = encoding === "base64" || encoding === "base64url" ? fromBase64(input) : new TextEncoder().encode(input);
    return describeBytes(bytes);
  },
};

const PBKDF2_ROUNDS = 100_000;

async function derive(password: string, salt: Uint8Array, rounds: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: salt as BufferSource, iterations: rounds }, key, 256);
  return new Uint8Array(bits);
}

const passwords = {
  async hash(password: string): Promise<string> {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await derive(password, salt, PBKDF2_ROUNDS);
    return `pbkdf2-sha256$${PBKDF2_ROUNDS}$${toBase64(salt, false)}$${toBase64(hash, false)}`;
  },
  async verify(password: string, stored: string): Promise<boolean> {
    const [scheme, rounds, salt, expected] = stored.split("$");
    if (scheme !== "pbkdf2-sha256" || !rounds || !salt || !expected) return false;
    const actual = toBase64(await derive(password, fromBase64(salt), Number(rounds)), false);
    return actual === expected;
  },
};

const memoryFiles = new Map<string, Blob>();

function demoFile(path: string): Blob & { exists(): Promise<boolean> } {
  const blob = memoryFiles.get(path) ?? new Blob([]);
  return Object.assign(blob, { exists: async () => memoryFiles.has(path) });
}

async function demoWrite(path: string, data: unknown): Promise<number> {
  const blob = data instanceof Blob ? data : new Blob([data as BlobPart]);
  memoryFiles.set(path, blob);
  return blob.size;
}

root.process ??= { env: {} };
root.Buffer ??= demoBuffer;
root.Bun ??= { password: passwords, file: demoFile, write: demoWrite };

export { passwords as demoPasswords };
