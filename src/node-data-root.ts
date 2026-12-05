import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export function nodeHypitDataRoot(): string {
  const override = process.env.HYPIT_DATA_ROOT?.trim();
  if (override && override.length > 0) return resolve(override);
  if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "Hypit");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Hypit");
  const xdgDataHome = process.env.XDG_DATA_HOME;
  return join(xdgDataHome && isAbsolute(xdgDataHome) ? xdgDataHome : join(homedir(), ".local", "share"), "hypit");
}

export function nodeHypitCacheRoot(): string {
  const override = process.env.HYPIT_CACHE_ROOT?.trim();
  if (override && override.length > 0) return resolve(override);
  if (process.platform === "darwin") return join(homedir(), "Library", "Caches", "Hypit");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "Hypit", "cache");
  const xdgCacheHome = process.env.XDG_CACHE_HOME;
  return join(xdgCacheHome && isAbsolute(xdgCacheHome) ? xdgCacheHome : join(homedir(), ".cache"), "hypit");
}

export function nodeHypitDefaultProjectsDir(): string {
  const override = process.env.HYPIT_PROJECTS_DIR?.trim();
  if (override && override.length > 0) return resolve(override);
  return join(homedir(), "Documents", "Hypit", "Projects");
}
