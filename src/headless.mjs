import { constants } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";

const engineEntry = path.join("scripts", "start-engine.cjs");

export function browserCandidates(platform, env, home) {
  if (env.DINOCTOR_CHROME) return [env.DINOCTOR_CHROME];
  if (platform === "darwin") {
    const chrome = path.join("Google Chrome.app", "Contents", "MacOS", "Google Chrome");
    return [path.join("/Applications", chrome), path.join(home, "Applications", chrome)];
  }
  return [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA]
    .filter(Boolean)
    .map(root => path.join(root, "Google", "Chrome", "Application", "chrome.exe"));
}

async function firstAccessible(paths, mode = constants.F_OK) {
  for (const candidate of paths) {
    try {
      await access(candidate, mode);
      return candidate;
    } catch { /* try the next installation */ }
  }
}

export async function findEngine(home, override) {
  const root = path.join(home, "engine");
  const versions = override ? [] : await readdir(root).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const candidates = override ? [override] : versions
    .filter(version => /^\d+\.\d+\.\d+$/.test(version))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    .map(version => path.join(root, version));
  for (const dir of candidates) {
    if (await firstAccessible([path.join(dir, engineEntry)]) && (await stat(path.join(dir, "node_modules")).catch(() => null))?.isDirectory()) {
      return realpath(dir);
    }
  }
  throw new Error("Dinoctor's engine was not found. Open the desktop app once to set it up, or set DINOCTOR_ENGINE to the installed engine directory.");
}
