import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const STARTUP_MS = 90_000;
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

async function reservePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.once("error", reject).listen(0, "127.0.0.1", resolve));
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

function launch(command, args, { cwd, env }) {
  const child = spawn(command, args, {
    cwd, env, windowsHide: true, detached: process.platform === "darwin", stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let failure;
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", chunk => { output = (output + chunk).slice(-4096); });
  }
  child.on("error", error => { failure = error; });
  const finished = new Promise(resolve => child.once("close", resolve));
  return {
    child, finished,
    output: () => output,
    assertRunning(label) {
      if (failure) throw new Error(`${label}: ${failure.message}`);
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${label} exited.\n${output}`);
    },
  };
}

async function waitFor(check, label, signal) {
  const deadline = Date.now() + STARTUP_MS;
  while (Date.now() < deadline) {
    signal.throwIfAborted();
    if (await check()) return;
    await delay(250, undefined, { signal });
  }
  throw new Error(`Timed out starting ${label}.`);
}

async function stop(worker) {
  if (!worker?.child.pid) return;
  const { child, finished } = worker;
  const running = child.exitCode === null && child.signalCode === null;
  if (process.platform === "win32") {
    if (running) {
      await new Promise(resolve => execFile("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, error => {
        if (error) child.kill();
        resolve();
      }));
    }
  } else {
    try { process.kill(-child.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    if (!(await Promise.race([finished.then(() => true), delay(2000, false, { ref: false })]))) {
      try { process.kill(-child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  }
  await Promise.race([finished, delay(2000, undefined, { ref: false })]);
}
