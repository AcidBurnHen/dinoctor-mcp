import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, cp, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, stat, symlink, unlink } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { api, dataFolder, engineUp, page } from "./connect.mjs";

const STARTUP_MS = 90_000;
const engineEntry = path.join("scripts", "start-engine.cjs");
const rebuildsPicker = new Set(["0.4.8", "0.4.10"]);
const sharedPickerAssets = new Map([["0.4.10", ["clips", "docu", "thumb-samples"]]]);

export async function awaitStartup(startup, signal) {
  signal.throwIfAborted();
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([startup, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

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

export async function retryEngineBind(start, signal) {
  for (let attempt = 1; ; attempt++) {
    signal.throwIfAborted();
    try { return await start(); }
    catch (error) { if (error.code !== "EADDRINUSE" || attempt === 3) throw error; }
  }
}

export function isEngineBindConflict(output, port) {
  return output.split(/\r?\n/).some(line =>
    line === `Dinoctor is already running at http://localhost:${port}` ||
    line.startsWith(`Another program is using port ${port},`));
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
  const exited = new Promise(resolve => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  return {
    child, finished, exited,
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

export async function awaitEngineOutput(worker, port, signal) {
  signal.throwIfAborted();
  const reader = createInterface({ input: worker.child.stdout, crlfDelay: Infinity });
  const timeout = new AbortController();
  const announced = new Promise(resolve => {
    reader.on("line", line => {
      if (line === `Dinoctor: http://localhost:${port}`) resolve();
    });
  });
  const exited = worker.finished.then(() => {
    worker.assertRunning("Dinoctor engine");
    throw new Error("Dinoctor engine exited before readiness.");
  });
  const expired = delay(STARTUP_MS, undefined, { signal: timeout.signal }).then(() => {
    throw new Error("Timed out starting the Dinoctor engine.");
  });
  try {
    await awaitStartup(Promise.race([announced, exited, expired]), signal);
    worker.assertRunning("Dinoctor engine");
  } finally {
    timeout.abort();
    reader.close();
  }
}

export function windowsTaskkill(systemRoot = process.env.SystemRoot) {
  if (!systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) return;
  return path.win32.join(systemRoot, "System32", "taskkill.exe");
}

async function stop(worker) {
  if (!worker?.child.pid) return;
  const { child, finished } = worker;
  const running = child.exitCode === null && child.signalCode === null;
  if (process.platform === "win32") {
    if (running) {
      const taskkill = windowsTaskkill();
      if (!taskkill) child.kill();
      else await new Promise(resolve => execFile(taskkill, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, error => {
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

async function copyThumbnails(source, target, info, options, signal) {
  const entries = await readdir(source);
  await mkdir(target, { recursive: true });
  let next = 0;
  let failed = false;
  async function copyNext() {
    try {
      while (!failed && next < entries.length) {
        signal.throwIfAborted();
        const entry = entries[next++];
        await cp(path.join(source, entry), path.join(target, entry), options);
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  }
  // Drain active writes before the owner can remove an aborted workspace.
  const results = await Promise.allSettled(Array.from({ length: Math.min(4, entries.length) }, copyNext));
  const error = results.find(result => result.status === "rejected");
  if (error) throw error.reason;
  await chmod(target, info.mode);
}

export async function copyEngineDirectory(engineSource, work, signal, shared = new Set()) {
  signal.throwIfAborted();
  const generated = path.join(engineSource, "picker", "build");
  const rebuilds = rebuildsPicker.has(path.basename(engineSource));
  const thumbs = path.join(engineSource, "picker", "thumbs");
  const info = process.platform === "win32" && !shared.has(thumbs)
    ? await lstat(thumbs).catch(error => { if (error.code !== "ENOENT") throw error; })
    : undefined;
  const parallel = info?.isDirectory();
  const options = {
    recursive: true,
    mode: constants.COPYFILE_FICLONE,
    filter: source => {
      signal.throwIfAborted();
      return !shared.has(source) && !["node_modules", ".build", ".build-next"].includes(path.basename(source)) &&
        !(rebuilds && source === generated);
    },
  };
  await cp(engineSource, work, { ...options, filter: source => options.filter(source) && !(parallel && source === thumbs) });
  if (parallel) await copyThumbnails(thumbs, path.join(work, "picker", "thumbs"), info, options, signal);
}

export async function prepareEngineWorkspace(engineSource, work, signal, links) {
  const shared = new Set([path.join(engineSource, "node_modules")]);
  // The installed sample assets are static in this release. Fonts and generated thumbnails can be changed by style jobs.
  for (const asset of sharedPickerAssets.get(path.basename(engineSource)) ?? []) {
    const source = path.join(engineSource, "picker", asset);
    const info = await lstat(source).catch(error => { if (error.code !== "ENOENT") throw error; });
    if (info?.isDirectory()) shared.add(source);
  }
  await copyEngineDirectory(engineSource, work, signal, shared);
  for (const source of shared) {
    signal.throwIfAborted();
    const target = path.join(work, path.relative(engineSource, source));
    await symlink(source, target, process.platform === "win32" ? "junction" : "dir");
    links.push(target);
  }
}

export function workerEnvironment(engineSource, data, temp) {
  return {
    ...process.env,
    SCENE_BUILDER_DATA: data,
    SCENE_BUILDER_HOME: path.join(data, "style-builder"),
    SCENE_BUILDER_LIBRARY: path.join(data, "library.json"),
    SCENE_BUILDER_APP: "desktop",
    SCENE_BUILDER_VERSION: path.basename(engineSource),
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
  };
}

function headlessDataRoot() {
  if (process.env.DINOCTOR_HEADLESS_HOME) return process.env.DINOCTOR_HEADLESS_HOME;
  const home = os.homedir();
  const appData = process.platform === "win32"
    ? process.env.LOCALAPPDATA || path.join(home, "AppData", "Local")
    : path.join(home, "Library", "Application Support");
  return path.join(appData, "Dinoctor", "headless");
}

export function projectDataDirectory(project, root = headlessDataRoot()) {
  const id = createHash("sha256").update(project).digest("hex");
  return path.join(root, id, "data");
}

async function ensurePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory()) throw new Error(`Headless data must be a regular directory: ${directory}`);
  if (process.platform !== "win32" && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0)) {
    throw new Error(`Headless data needs an owner-only directory: ${directory}`);
  }
}

export async function cachedEngineWorkspace(engineSource, data, signal) {
  const buildId = await readFile(path.join(engineSource, "build-id"), "utf8").catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!buildId?.trim()) return undefined;
  const cachePath = path.join(path.dirname(data), "engines");
  await ensurePrivateDirectory(cachePath);
  const cache = await realpath(cachePath);
  const key = createHash("sha256").update(JSON.stringify([1, engineSource, buildId])).digest("hex").slice(0, 24);
  const work = path.join(cache, key);
  const previous = await readdir(cache, { withFileTypes: true });
  const existing = previous.find(entry => entry.name === key);
  if (existing) {
    if (!existing.isDirectory()) throw new Error(`The cached Dinoctor workspace is not a regular directory: ${work}`);
    return work;
  }

  const staging = await mkdtemp(path.join(cache, ".stage-"));
  if (path.dirname(await realpath(staging)) !== cache) throw new Error("Unexpected engine staging directory.");
  const stagedWork = path.join(staging, "engine");
  const links = [];
  try {
    await prepareEngineWorkspace(engineSource, stagedWork, signal, links);
    signal.throwIfAborted();
    await rename(stagedWork, work);
    links.length = 0;
  } finally {
    for (const link of links) await unlink(link);
    await rm(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }

  // The project lock makes it safe to discard earlier installed builds of this private workspace.
  for (const entry of previous) {
    if (!entry.isDirectory() || !/^[0-9a-f]{24}$/.test(entry.name)) continue;
    const obsolete = path.join(cache, entry.name);
    if (path.dirname(await realpath(obsolete)) !== cache) continue;
    await rm(obsolete, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }
  return work;
}

async function savedProject(project) {
  const file = JSON.parse(await readFile(project, "utf8"));
  const snapshot = file?.project ?? file;
  if (!Array.isArray(snapshot?.scenes)) throw new Error("This file isn't a saved Dinoctor project.");
  return snapshot;
}

export async function seedProjectStyle(style, data, signal, installedHome = process.env.SCENE_BUILDER_HOME || path.join(os.homedir(), ".scene-builder")) {
  if (typeof style !== "string" || !/^[a-z0-9][a-z0-9_-]*$/i.test(style)) return;
  const source = path.join(installedHome, "my-styles", style);
  const optionalStat = file => lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!(await optionalStat(source))?.isDirectory() || !(await optionalStat(path.join(source, "manifest.json")))?.isFile()) return;

  const imports = path.join(data, "style-builder", "my-styles");
  await ensurePrivateDirectory(path.dirname(imports));
  await ensurePrivateDirectory(imports);
  const destination = path.join(imports, style);
  if (await optionalStat(destination)) return;
  const root = await realpath(imports);
  const staging = await mkdtemp(path.join(root, ".style-"));
  if (path.dirname(await realpath(staging)) !== root) throw new Error("Unexpected style staging directory.");
  const prepared = path.join(staging, "style");
  try {
    await cp(source, prepared, {
      recursive: true, mode: constants.COPYFILE_FICLONE,
      async filter(file) {
        signal.throwIfAborted();
        const info = await lstat(file);
        return info.isDirectory() || info.isFile();
      },
    });
    signal.throwIfAborted();
    await rename(prepared, destination);
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
  }
}

export async function missingProjectMedia(project, signal) {
  const result = await api("POST", "/api/project/missing", { project: await savedProject(project) }, 30_000, signal);
  return result.missing.map(({ name, kind }) => ({ name, kind }));
}

export async function collectProject(project, folder, signal) {
  if (!path.isAbsolute(folder)) throw new Error("Give an absolute destination directory for the portable project.");
  return api("POST", "/api/project/collect", {
    project: await savedProject(project), name: path.basename(project, path.extname(project)), folder, zip: false,
  }, 120_000, signal);
}

export async function startHeadless(projectPath, signal) {
  if (!["win32", "darwin"].includes(process.platform)) throw new Error("Headless Dinoctor is supported on Windows and macOS.");
  const project = await realpath(projectPath);
  if (path.extname(project).toLowerCase() !== ".dino" || !(await stat(project)).isFile()) throw new Error("--headless needs an existing .dino project file.");
  const [engineSource, chrome] = await Promise.all([
    findEngine(dataFolder(), process.env.DINOCTOR_ENGINE),
    firstAccessible(browserCandidates(process.platform, process.env, os.homedir()), constants.X_OK),
  ]);
  if (!chrome) throw new Error("Google Chrome was not found. Install Chrome, or set DINOCTOR_CHROME to its executable.");
  signal.throwIfAborted();

  const lockPath = path.join(path.dirname(project), `.${path.basename(project)}.dinoctor-mcp.lock`);
  const lock = await open(lockPath, "wx", 0o600).catch(error => {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`A headless session already holds ${project}. If it stopped unexpectedly, verify it is closed before removing ${lockPath}.`);
  });

  let scratch, engine, browser;
  const linkedDirectories = [];
  async function close() {
    try {
      const results = await Promise.allSettled([stop(browser), stop(engine)]);
      const error = results.find(result => result.status === "rejected");
      if (error) throw error.reason;
      for (const link of linkedDirectories) await unlink(link);
      if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
    } finally {
      await lock.close();
      await unlink(lockPath);
    }
  }

  try {
    await lock.writeFile(`${process.pid}\n`);
    scratch = await mkdtemp(path.join(await realpath(os.tmpdir()), "dino-mcp-"));
    const temp = path.join(scratch, "tmp");
    await mkdir(temp);
    // Dinoctor stores settings and credentials as well as assets in its data directory.
    const root = headlessDataRoot();
    if (!path.isAbsolute(root)) throw new Error("DINOCTOR_HEADLESS_HOME must be an absolute private directory.");
    const data = projectDataDirectory(project, root);
    await ensurePrivateDirectory(root);
    await ensurePrivateDirectory(path.dirname(data));
    await ensurePrivateDirectory(data);
    await seedProjectStyle((await savedProject(project)).style, data, signal);
    const cached = await cachedEngineWorkspace(engineSource, data, signal);
    const work = cached ?? path.join(scratch, "engine");
    if (!cached) await prepareEngineWorkspace(engineSource, work, signal, linkedDirectories);

    const engineEnv = workerEnvironment(engineSource, data, temp);
    const port = await retryEngineBind(async () => {
      const candidate = await reservePort();
      signal.throwIfAborted();
      engine = launch(process.execPath, [path.join(work, engineEntry)], {
        cwd: work, env: { ...engineEnv, SCENE_BUILDER_PORT: String(candidate) },
      });
      try {
        await awaitEngineOutput(engine, candidate, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (engine.child.exitCode !== null && isEngineBindConflict(engine.output(), candidate)) {
          await stop(engine);
          engine = undefined;
          error.code = "EADDRINUSE";
        }
        throw error;
      }
      return candidate;
    }, signal);

    process.env.DINOCTOR_PORT = String(port);
    const autosaveFolder = path.join(data, "autosaves");
    const projectsFolder = path.join(data, "projects");
    await ensurePrivateDirectory(autosaveFolder);
    await ensurePrivateDirectory(projectsFolder);
    // The picker reads these settings on its first page load. Keep fallback saves private too.
    await api("POST", "/api/settings", { autosaveFolder, projectsFolder }, 30_000, signal);

    browser = launch(chrome, ["--headless", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
      `--user-data-dir=${path.join(scratch, "browser")}`, `http://localhost:${port}/`], { cwd: scratch });
    const assertRunning = () => {
      engine.assertRunning("Dinoctor engine");
      browser.assertRunning("Headless Chrome");
    };
    await waitFor(async () => {
      assertRunning();
      return (await engineUp()).page;
    }, "the headless editor", signal);
    await page("open_project", { path: project }, 30_000, signal);
    const missingMedia = await missingProjectMedia(project, signal);
    signal.throwIfAborted();
    return { project, port, missingMedia, close, assertRunning, exited: Promise.race([engine.exited, browser.exited]) };
  } catch (error) {
    try { await close(); } catch (cleanupError) { console.error(`Dinoctor headless cleanup: ${cleanupError.message}`); }
    throw error;
  }
}

export function projectSavePath(project, platform = process.platform) {
  if (platform !== "win32") return project;
  const unc = project.replace(/^\\\\\?\\UNC\\/i, "\\\\");
  return /^\\\\(?![?.]\\)[^\\]+\\[^\\]+\\/.test(unc) ? unc.replaceAll("\\", "/") : project;
}

export async function projectArguments(tool, args, project, configuredPath = project) {
  if (tool !== "open_project" && tool !== "save_project") return args;
  // Only the configured spelling and the path resolved at startup are authorized. Do not touch the filesystem here.
  const normalize = value => {
    const absolute = path.resolve(value);
    return process.platform === "win32" ? path.toNamespacedPath(absolute).toLowerCase() : absolute;
  };
  if (args.name !== undefined || (args.path !== undefined &&
      ![project, configuredPath].some(allowed => normalize(allowed) === normalize(args.path)))) {
    throw new Error(`This headless session is bound to ${project}. Start a separate MCP connection for another project.`);
  }
  return { ...args, path: tool === "save_project" ? projectSavePath(project) : project };
}
