import type { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { randomToken } from "./db.ts";
import { sameImageFamily, sniffMime } from "./security.ts";

/** The upload's bytes don't match its declared type (or an allowed one). */
export class FileTypeError extends Error {}

const sniff = async (blob: Blob) => sniffMime(new Uint8Array(await blob.slice(0, 16).arrayBuffer()));

/** Each file is at most this big (originals are kept as they are). */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_THUMB_BYTES = 1024 * 1024;
const TRASH_DAYS = 30;

/** Shown in the browser; anything else is downloaded, so an uploaded page or SVG can never run. */
export const INLINE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/heic", "image/heif", "application/pdf"]);

export type FileRow = {
  id: number;
  token: string;
  idea_id: number | null;
  event_id: number | null;
  queue_id: number | null;
  recipe_id: number | null;
  role: string | null;
  name: string;
  mime: string;
  size: number;
  width: number | null;
  height: number | null;
  has_thumb: number;
  uploaded_by: number | null;
  created_at: string;
};

/** The file's display name, without folders or control characters. */
export function cleanName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 200);
  return clean || "fichier";
}

/**
 * Files live on disk under random names (never the uploaded one); the database knows the rest.
 * Deleted files sit in .trash for 30 days before they're gone for good.
 */
export function createFileStore(db: Database, dir: string) {
  const trashDir = join(dir, ".trash");
  mkdirSync(trashDir, { recursive: true });

  const pathOf = (token: string) => join(dir, token);
  const thumbOf = (token: string) => join(dir, `${token}.thumb`);

  async function save(
    file: File,
    thumb: Blob | null,
    meta: { idea_id: number | null; event_id: number | null; queue_id?: number | null; recipe_id?: number | null; role?: string | null; width: number | null; height: number | null; uploaded_by: number | null },
    /** When set, the file's bytes must be one of these types. */
    allowed?: string[],
  ): Promise<FileRow> {
    // A file shown in the browser must really be what it claims (magic bytes), so a page or a script
    // can't be uploaded as "image/png"; other types are only ever downloaded.
    const mime = (file.type || "application/octet-stream").split(";")[0]!.trim().toLowerCase();
    const sniffed = await sniff(file);
    if (INLINE_TYPES.has(mime) && !sameImageFamily(mime, sniffed)) throw new FileTypeError("Le contenu du fichier ne correspond pas à son type");
    if (allowed && !(sniffed && allowed.includes(sniffed))) throw new FileTypeError("Type de fichier non accepté");
    const hasThumb = !!thumb && thumb.size > 0 && thumb.size <= MAX_THUMB_BYTES && thumb.type === "image/jpeg" && (await sniff(thumb)) === "image/jpeg";
    const token = randomToken(18);
    await Bun.write(pathOf(token), file);
    if (hasThumb) await Bun.write(thumbOf(token), thumb!);
    return db
      .query<FileRow, [string, number | null, number | null, number | null, number | null, string | null, string, string, number, number | null, number | null, number, number | null]>(
        `INSERT INTO files (token, idea_id, event_id, queue_id, recipe_id, role, name, mime, size, width, height, has_thumb, uploaded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(token, meta.idea_id, meta.event_id, meta.queue_id ?? null, meta.recipe_id ?? null, meta.role ?? null, cleanName(file.name), mime, file.size, meta.width, meta.height, hasThumb ? 1 : 0, meta.uploaded_by)!;
  }

  /** Duplicates queue source files onto a published recipe (used for multi-recipe pages with ?keep=1). */
  function cloneToRecipe(rows: FileRow[], recipeId: number): FileRow[] {
    const cloned: FileRow[] = [];
    for (const r of rows) {
      const token = randomToken(18);
      if (existsSync(pathOf(r.token))) copyFileSync(pathOf(r.token), pathOf(token));
      const hasThumb = r.has_thumb && existsSync(thumbOf(r.token)) ? 1 : 0;
      if (hasThumb) copyFileSync(thumbOf(r.token), thumbOf(token));
      cloned.push(
        db
          .query<FileRow, [string, number, string, string, number, number | null, number | null, number, number | null]>(
            `INSERT INTO files (token, idea_id, event_id, queue_id, recipe_id, role, name, mime, size, width, height, has_thumb, uploaded_by)
             VALUES (?, NULL, NULL, NULL, ?, 'source', ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          )
          .get(token, recipeId, r.name, r.mime, r.size, r.width, r.height, hasThumb, r.uploaded_by)!,
      );
    }
    return cloned;
  }

  /** Moves the files to the trash and forgets them. */
  function remove(rows: Pick<FileRow, "id" | "token">[]) {
    for (const r of rows) {
      for (const p of [pathOf(r.token), thumbOf(r.token)]) {
        if (!existsSync(p)) continue;
        const dest = join(trashDir, p.slice(dir.length + 1));
        renameSync(p, dest);
        utimesSync(dest, new Date(), new Date()); // the 30 days start now
      }
      db.query("DELETE FROM files WHERE id = ?").run(r.id);
    }
  }

  /** Files attached to nothing any more (idea, event, waiting recipe or recipe all gone) go to the trash; old trash is emptied. */
  function sweep(now = Date.now()) {
    remove(db.query<FileRow, []>("SELECT * FROM files WHERE idea_id IS NULL AND event_id IS NULL AND queue_id IS NULL AND recipe_id IS NULL").all());
    for (const f of readdirSync(trashDir)) {
      const p = join(trashDir, f);
      if (now - statSync(p).mtimeMs > TRASH_DAYS * 86400000) rmSync(p);
    }
  }

  return { save, cloneToRecipe, remove, sweep, pathOf, thumbOf };
}

export type FileStore = ReturnType<typeof createFileStore>;
