/**
 * Where uploaded files live. Until Phase 5 moves files to R2, the new API uses the same place
 * the live site does: the StoredObject table in PostgreSQL (the old STORAGE_DRIVER=db), so both
 * APIs read each other's uploads. Row-level security limits it to this workspace's keys.
 *
 * Keys starting with "seed/" are the bundled demo media (avatars, photos, GIFs), read-only, from
 * a folder (SEED_MEDIA_DIR; web/assets/seed while web/ exists).
 *
 * Large files are streamed out 1 MB at a time, each read in its own short transaction.
 */
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client";
import { withActor } from "../db/tx";

export interface StoredFile {
  size: number;
  /** The bytes (or a byte range, inclusive), as a stream. */
  stream(range?: { start: number; end: number }): Readable;
}

export interface FileStorage {
  put(key: string, data: Buffer): Promise<void>;
  get(key: string): Promise<StoredFile | null>;
  delete(key: string): Promise<void>;
  deletePrefix(prefix: string): Promise<void>;
}

export const STORAGE = Symbol("STORAGE");

const READ_CHUNK = 1024 * 1024;

function validKey(key: string) {
  if (!key || key.includes("..") || key.startsWith("/") || path.isAbsolute(key)) throw new Error("invalid storage key");
}

/** The bundled seed media, read-only. */
async function seedFile(dir: string, key: string): Promise<StoredFile | null> {
  const file = path.join(dir, key.slice("seed/".length));
  if (!file.startsWith(path.resolve(dir) + path.sep) && path.resolve(file) !== path.resolve(dir)) return null;
  try {
    const st = await fs.stat(file);
    return { size: st.size, stream: (range) => createReadStream(file, range ? { start: range.start, end: range.end } : undefined) };
  } catch {
    return null;
  }
}

/** Workspace files live under ws/<workspace id>/; the key says whose file it is. */
const WORKSPACE_KEY = /^ws\/([A-Za-z0-9_-]+)\//;

export class DbFileStorage implements FileStorage {
  /**
   * workspaceId: the live workspace, for keys outside ws/<id>/. Demo mode passes null: there each
   * request has its own workspace, and every key names it.
   */
  constructor(
    private readonly db: Db,
    private readonly workspaceId: string | null,
    private readonly seedDir: string,
  ) {}

  private run<T>(key: string, work: Parameters<typeof withActor<T>>[2]) {
    const workspaceId = WORKSPACE_KEY.exec(key)?.[1] ?? this.workspaceId;
    if (!workspaceId) throw new Error("storage key names no workspace");
    // In the live database row-level security still refuses another workspace's key.
    return withActor(this.db, { workspaceId, userId: null }, work);
  }

  async put(key: string, data: Buffer) {
    if (key.startsWith("seed/")) throw new Error("seed storage is read-only");
    validKey(key);
    await this.run(key, (tx) =>
      tx.execute(sql`
        INSERT INTO "StoredObject" ("key", "data", "size") VALUES (${key}, ${data}, ${data.length})
        ON CONFLICT ("key") DO UPDATE SET "data" = EXCLUDED."data", "size" = EXCLUDED."size", "createdAt" = CURRENT_TIMESTAMP`),
    );
  }

  async get(key: string): Promise<StoredFile | null> {
    if (key.startsWith("seed/")) return seedFile(this.seedDir, key);
    validKey(key);
    const rows = (await this.run(key, (tx) => tx.execute(sql`SELECT "size" FROM "StoredObject" WHERE "key" = ${key}`))).rows as { size: number }[];
    const row = rows[0];
    if (!row) return null;
    const size = Number(row.size);
    return {
      size,
      stream: (range) => {
        const end = range ? range.end : size - 1;
        let pos = range ? range.start : 0;
        const read = async (from: number, length: number) =>
          (
            (await this.run(key, (tx) => tx.execute(sql`SELECT substring("data" FROM ${from + 1}::int FOR ${length}::int) AS chunk FROM "StoredObject" WHERE "key" = ${key}`)))
              .rows as { chunk: Buffer }[]
          )[0];
        return Readable.from(
          (async function* () {
            while (pos <= end) {
              const length = Math.min(READ_CHUNK, end - pos + 1);
              const r = await read(pos, length);
              if (!r) throw new Error("storage object disappeared");
              yield Buffer.from(r.chunk);
              pos += length;
            }
          })(),
        );
      },
    };
  }

  async delete(key: string) {
    if (key.startsWith("seed/")) return;
    validKey(key);
    await this.run(key, (tx) => tx.execute(sql`DELETE FROM "StoredObject" WHERE "key" = ${key}`));
  }

  async deletePrefix(prefix: string) {
    if (!prefix || prefix.startsWith("seed/")) return;
    validKey(prefix);
    // The prefix is a path: "a/p" removes "a/p" and "a/p/…" but not "a/p2".
    await this.run(prefix + "/", (tx) => tx.execute(sql`DELETE FROM "StoredObject" WHERE "key" = ${prefix} OR starts_with("key", ${prefix + "/"})`));
  }
}

/** Reads a whole stored file into memory (parted uploads, at most 40 MB). */
export async function readAll(file: StoredFile): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of file.stream()) chunks.push(Buffer.from(c as Buffer));
  return Buffer.concat(chunks);
}
