export const sep = "/";

function normalize(parts: Array<string | undefined>): string {
  const absolute = parts.some((part) => part?.startsWith("/"));
  const out: string[] = [];
  for (const part of parts) {
    for (const segment of (part ?? "").split("/")) {
      if (!segment || segment === ".") continue;
      if (segment === "..") out.pop();
      else out.push(segment);
    }
  }
  return `${absolute ? "/" : ""}${out.join("/")}`;
}

export function resolve(...parts: Array<string | undefined>): string {
  return normalize(parts);
}

export function join(...parts: Array<string | undefined>): string {
  return normalize(parts);
}
