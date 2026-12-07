import { createAvatar } from "@dicebear/core";
import * as notionistsNeutral from "@dicebear/notionists-neutral";

/** Avatar seeds: anything else is rejected, so a seed can go in a URL as is. */
export const AVATAR_SEED_RE = /^[A-Za-z0-9_-]{4,32}$/;

/** Least-recently-used cache: a Map keeps insertion order, so the first key is the oldest. */
const MAX_CACHED = 256;
const cache = new Map<string, string>();

/**
 * The face drawn from a seed ("Notionists Neutral" by Zoish, CC0): ink features on a transparent
 * background, so the app paints the member's colour behind it.
 */
export function avatarSvg(seed: string): string {
  let svg = cache.get(seed);
  if (svg) {
    cache.delete(seed);
  } else {
    svg = createAvatar(notionistsNeutral, { seed, backgroundColor: ["transparent"] })
      .toString()
      .replace(/fill="#000"/g, 'fill="#17120e"');
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
  }
  cache.set(seed, svg);
  return svg;
}

export const avatarCacheSize = () => cache.size;
