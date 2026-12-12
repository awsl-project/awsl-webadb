import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const APP_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
export interface AppMetadata {
  name?: string;
  icon?: { data: Buffer; contentType: string };
}

export function appDataDirectory() {
  return (
    process.env.WEBADB_DATA_DIR ||
    join(homedir(), ".local", "share", "awsl-webadb")
  );
}

type StateKind = "metadata" | "favorites" | "connections" | "nodes";

function statePath(kind: StateKind, key: string) {
  return join(
    appDataDirectory(),
    kind,
    `${createHash("sha256").update(key).digest("hex")}.json`,
  );
}

async function readState(kind: StateKind, key: string) {
  try {
    return JSON.parse(await readFile(statePath(kind, key), "utf8"));
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error as NodeJS.ErrnoException).code === "ENOENT"
    )
      return null;
    throw error;
  }
}

export async function writeState(
  kind: StateKind,
  key: string,
  value: unknown,
) {
  const path = statePath(kind, key);
  await mkdir(join(appDataDirectory(), kind), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function readAppMetadata(key: string) {
  const value = await readState("metadata", key);
  if (
    !value ||
    !Number.isFinite(value.expiresAt) ||
    value.expiresAt <= Date.now()
  )
    return null;
  return {
    expiresAt: value.expiresAt as number,
    value: {
      name: typeof value.name === "string" ? value.name : undefined,
      icon:
        value.icon?.data && typeof value.icon.contentType === "string"
          ? {
              data: Buffer.from(value.icon.data, "base64"),
              contentType: value.icon.contentType,
            }
          : undefined,
    } satisfies AppMetadata,
  };
}

export async function writeAppMetadata(key: string, value: AppMetadata) {
  const expiresAt = Date.now() + APP_CACHE_TTL;
  await writeState("metadata", key, {
    expiresAt,
    name: value.name,
    icon: value.icon && {
      data: value.icon.data.toString("base64"),
      contentType: value.icon.contentType,
    },
  });
  return expiresAt;
}

export async function readFavorites(device: string): Promise<string[] | null> {
  const value = await readState("favorites", device);
  return Array.isArray(value) ? value : null;
}

export function writeFavorites(device: string, packages: string[]) {
  return writeState("favorites", device, packages);
}

export async function readNodesState<T>(key = "registry"): Promise<T | null> {
  return (await readState("nodes", key)) as T | null;
}

/**
 * Strict reader for security-critical state (auth, identity, node registry):
 * only returns null when the file does not exist (ENOENT); corrupted JSON or
 * I/O errors propagate so callers never silently overwrite existing state.
 */
export async function readNodesStateStrict<T>(key = "registry"): Promise<T | null> {
  try {
    return JSON.parse(await readFile(statePath("nodes", key), "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

export async function loadOrCreateNodeState<T>(key: string, create: () => Promise<T>) {
  const saved = await readNodesStateStrict<T>(key);
  if (saved) return saved;
  const value = await create();
  const path = statePath("nodes", key);
  const temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(join(appDataDirectory(), "nodes"), { recursive: true });
  try {
    await writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
    await link(temporary, path);
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const winner = await readNodesStateStrict<T>(key);
    if (!winner) throw error;
    return winner;
  } finally {
    await rm(temporary, { force: true });
  }
}

export function writeNodesState(value: unknown, key = "registry") {
  return writeState("nodes", key, value);
}

export function removeState(kind: StateKind, key: string) {
  return rm(statePath(kind, key), { force: true });
}
