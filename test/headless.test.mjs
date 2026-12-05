import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, unlink, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { page } from "../src/connect.mjs";
import { createHeadlessSession } from "../src/headless-session.mjs";
import { awaitEngineOutput, awaitStartup, browserCandidates, cachedEngineWorkspace, copyEngineDirectory, findEngine, isEngineBindConflict, prepareEngineWorkspace, projectArguments, projectSavePath, retryEngineBind, seedProjectStyle, windowsTaskkill, workerEnvironment } from "../src/headless.mjs";

test("finds Chrome on macOS and Windows and honors an explicit executable", () => {
  const macChrome = path.join("Google Chrome.app", "Contents", "MacOS", "Google Chrome");
  assert.deepEqual(browserCandidates("darwin", {}, "/Users/test"), [
    path.join("/Applications", macChrome), path.join("/Users/test", "Applications", macChrome),
  ]);
  const windowRoots = ["C:/Program Files", "C:/Program Files (x86)", "C:/Users/test/AppData/Local"];
  assert.deepEqual(browserCandidates("win32", {
    ProgramFiles: windowRoots[0], "ProgramFiles(x86)": windowRoots[1], LOCALAPPDATA: windowRoots[2],
  }), windowRoots.map(root => path.join(root, "Google", "Chrome", "Application", "chrome.exe")));
  assert.deepEqual(browserCandidates("darwin", { DINOCTOR_CHROME: "/custom/chrome" }), ["/custom/chrome"]);
});

test("selects the newest installed engine, skipping incomplete installs", async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), "dinoctor-discovery-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const version of ["0.4.9", "0.4.10", "0.4.11"]) {
    const root = path.join(home, "engine", version);
    await mkdir(path.join(root, "node_modules"), { recursive: true });
    if (version === "0.4.11") continue;
    await mkdir(path.join(root, "scripts"));
    await writeFile(path.join(root, "scripts", "start-engine.cjs"), "");
  }
  assert.equal(path.basename(await findEngine(home)), "0.4.10");
  assert.equal(path.basename(await findEngine(home, path.join(home, "engine", "0.4.9"))), "0.4.9");
  await assert.rejects(findEngine(home, path.join(home, "missing")), /engine was not found/);
});

test("forces saves to the assigned project and rejects other output paths", async () => {
  const file = path.resolve("assigned.dino");
  assert.deepEqual(await projectArguments("save_project", {}, file), { path: file });
  assert.deepEqual(await projectArguments("open_project", { path: "assigned.dino" }, file), { path: file });
  assert.deepEqual(await projectArguments("save_project", { path: "project-alias.dino" }, file, "project-alias.dino"), { path: file });
  await assert.rejects(projectArguments("save_project", { path: "other.dino" }, file), /bound to/);
  await assert.rejects(projectArguments("save_project", { name: "other" }, file), /bound to/);
  const args = { id: "shot-a" };
  assert.equal(await projectArguments("get_shot", args, file), args);
});

test("Windows cleanup only resolves taskkill from a local system directory", () => {
  assert.equal(windowsTaskkill("D:\\Windows"), "D:\\Windows\\System32\\taskkill.exe");
  assert.equal(windowsTaskkill("Windows"), undefined);
  assert.equal(windowsTaskkill("\\\\server\\share"), undefined);
});

test("a cancelled request stops waiting without cancelling shared startup", async () => {
  let ready;
  const startup = new Promise(resolve => { ready = resolve; });
  const aborted = new AbortController();
  const cancelled = awaitStartup(startup, aborted.signal);
  const waiting = awaitStartup(startup, new AbortController().signal);
  aborted.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  ready("ready");
  assert.equal(await waiting, "ready");
});

test("worker shutdown aborts an in-flight project open", async t => {
  const peer = http.createServer();
  await new Promise((resolve, reject) => peer.once("error", reject).listen(0, "127.0.0.1", resolve));
  const originalPort = process.env.DINOCTOR_PORT;
  process.env.DINOCTOR_PORT = String(peer.address().port);
  t.after(() => {
    if (originalPort === undefined) delete process.env.DINOCTOR_PORT;
    else process.env.DINOCTOR_PORT = originalPort;
    peer.closeAllConnections();
    return new Promise(resolve => peer.close(resolve));
  });
  const signal = new AbortController();
  peer.once("request", () => signal.abort());
  await assert.rejects(page("open_project", {}, 5000, signal.signal), { name: "AbortError" });
});

test("retries confirmed bind conflicts and passes through other startup failures", async () => {
  const { signal } = new AbortController();
  const conflict = Object.assign(new Error("port already in use"), { code: "EADDRINUSE" });
  let attempts = 0;
  assert.equal(await retryEngineBind(async () => {
    if (++attempts < 3) throw conflict;
    return 37182;
  }, signal), 37182);
  attempts = 0;
  await assert.rejects(retryEngineBind(async () => { attempts++; throw conflict; }, signal), conflict);
  assert.equal(attempts, 3);
  attempts = 0;
  await assert.rejects(retryEngineBind(async () => { attempts++; throw new Error("engine failed"); }, signal), /engine failed/);
  assert.equal(attempts, 1);
});

test("headless status and reference tools work without opening a project", async t => {
  const server = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
  const client = new Client({ name: "dinoctor-local-tools-test", version: "1" });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [server, "--headless", path.join(server, "missing.dino")],
  }));
  const status = await client.callTool({ name: "status", arguments: {} });
  assert.equal(!!status.isError, false);
  assert.equal(status.structuredContent.open, false);
  for (const name of ["how_to", "directing_guide"]) {
    const result = await client.callTool({ name, arguments: {} });
    assert.equal(!!result.isError, false);
    assert.match(result.content[0].text, /shot/i);
  }
});

test("only known engine versions skip their generated picker build", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dinoctor-copy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [version, expectCopied] of [["0.4.10", false], ["0.4.99", true]]) {
    const source = path.join(root, version);
    const work = path.join(root, `${version}-work`);
    await mkdir(path.join(source, "picker", "build"), { recursive: true });
    await mkdir(path.join(source, "other", "build"), { recursive: true });
    await copyEngineDirectory(source, work, new AbortController().signal);
    assert.equal((await readdir(path.join(work, "picker"))).includes("build"), expectCopied);
    assert.deepEqual(await readdir(path.join(work, "other")), ["build"]);
  }
});

test("shares installed samples but keeps mutable picker assets private", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dinoctor-assets-"));
  const links = [];
  t.after(async () => {
    for (const link of links) await unlink(link);
    await rm(root, { recursive: true, force: true });
  });
  const source = path.join(root, "0.4.10");
  const work = path.join(root, "work");
  for (const folder of ["node_modules", "picker/docu", "picker/fonts", "picker/thumbs"]) {
    await mkdir(path.join(source, folder), { recursive: true });
  }
  await writeFile(path.join(source, "picker/docu/asset.txt"), "sample");
  await writeFile(path.join(source, "picker/fonts/style.txt"), "installed font");
  await prepareEngineWorkspace(source, work, new AbortController().signal, links);
  assert.equal(await realpath(path.join(work, "picker/docu")), await realpath(path.join(source, "picker/docu")));
  assert.equal(await readFile(path.join(work, "picker/docu/asset.txt"), "utf8"), "sample");
  assert.notEqual(await realpath(path.join(work, "picker/thumbs")), await realpath(path.join(source, "picker/thumbs")));
  await writeFile(path.join(work, "picker/fonts/style.txt"), "worker font");
  assert.equal(await readFile(path.join(source, "picker/fonts/style.txt"), "utf8"), "installed font");
});

test("engine readiness requires a complete log line for the assigned port", async () => {
  const stdout = new PassThrough();
  const signal = new AbortController();
  const worker = { child: { stdout }, finished: new Promise(() => {}), assertRunning() {} };
  let ready = false;
  const startup = awaitEngineOutput(worker, 37182, signal.signal).then(() => { ready = true; });
  stdout.write("Dinoctor: http://localhost:37181\r\nDinoctor: http://loc");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ready, false);
  stdout.write("alhost:37182\r\n");
  await startup;
  assert.equal(ready, true);
  stdout.end();
});

test("each engine and render subprocess gets its own temp directory", () => {
  const first = workerEnvironment("/engines/0.4.10", "/projects/one", "/workers/one/tmp");
  const second = workerEnvironment("/engines/0.4.10", "/projects/two", "/workers/two/tmp");
  for (const key of ["TMPDIR", "TMP", "TEMP"]) {
    assert.equal(first[key], "/workers/one/tmp");
    assert.equal(second[key], "/workers/two/tmp");
  }
});

test("style-builder settings and job state follow their headless project", () => {
  const first = workerEnvironment("/engines/0.4.10", "/projects/one", "/workers/one/tmp");
  const second = workerEnvironment("/engines/0.4.10", "/projects/two", "/workers/two/tmp");
  assert.equal(first.SCENE_BUILDER_HOME, path.join("/projects/one", "style-builder"));
  assert.equal(second.SCENE_BUILDER_HOME, path.join("/projects/two", "style-builder"));
});

test("both engine bind diagnostics identify only the worker's port", () => {
  assert.equal(isEngineBindConflict("Step: starting\r\nDinoctor is already running at http://localhost:37182\r\n", 37182), true);
  assert.equal(isEngineBindConflict("Another program is using port 37182, choose another.\n", 37182), true);
  assert.equal(isEngineBindConflict("Dinoctor is already running at http://localhost:371823\n", 37182), false);
  assert.equal(isEngineBindConflict("Dinoctor: http://localhost:37182\n", 37182), false);
});

test("Windows share saves use an equivalent editor-compatible spelling", () => {
  const unc = "\\\\server\\share\\folder\\assigned.dino";
  const formatted = projectSavePath(unc, "win32");
  assert.equal(formatted, "//server/share/folder/assigned.dino");
  assert.equal(path.win32.normalize(formatted), unc);
  assert.equal(projectSavePath("\\\\?\\UNC\\server\\share\\folder\\assigned.dino", "win32"), formatted);
  assert.equal(projectSavePath("Z:\\folder\\assigned.dino", "win32"), "Z:\\folder\\assigned.dino");
  assert.equal(projectSavePath("/Volumes/share/assigned.dino", "darwin"), "/Volumes/share/assigned.dino");
});

test("abandoned startup releases its lock before a new request retries", async () => {
  let starts = 0;
  let stopping;
  let finishCleanup;
  const startedStopping = new Promise(resolve => { stopping = resolve; });
  const cleanup = new Promise(resolve => { finishCleanup = resolve; });
  const worker = { close() {} };
  const session = createHeadlessSession(async signal => {
    if (++starts > 1) return worker;
    await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }));
    stopping();
    await cleanup;
    signal.throwIfAborted();
  }, 5);
  const abort = new AbortController();
  const waiting = assert.rejects(session.get(abort.signal), { name: "AbortError" });
  abort.abort();
  await waiting;
  await startedStopping;
  assert.equal(session.phase, "stopping");
  const next = session.get(new AbortController().signal);
  assert.equal(starts, 1);
  finishCleanup();
  assert.equal(await next, worker);
  assert.equal(session.phase, "ready");
  await session.close();
});

test("cancelling one waiter preserves startup for another live request", async () => {
  let finishStartup;
  const worker = { close() {} };
  const session = createHeadlessSession(() => new Promise(resolve => { finishStartup = resolve; }), 5);
  const abort = new AbortController();
  const cancelled = assert.rejects(session.get(abort.signal), { name: "AbortError" });
  const waiting = session.get(new AbortController().signal);
  abort.abort();
  await cancelled;
  finishStartup(worker);
  assert.equal(await waiting, worker);
  await session.close();
});

test("renderer workspace paths and source timestamps survive a reconnect and follow build updates", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dinoctor-engine-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "installed", "0.4.10");
  const data = path.join(root, "project", "data");
  const { signal } = new AbortController();
  for (const folder of [path.join(source, "src"), path.join(source, "node_modules"), data]) await mkdir(folder, { recursive: true });
  await writeFile(path.join(source, "src", "sample.ts"), "original");
  assert.equal(await cachedEngineWorkspace(source, data, signal), undefined);
  await writeFile(path.join(source, "build-id"), "build 1");

  const first = await cachedEngineWorkspace(source, data, signal);
  const scene = path.join(first, "src", "sample.ts");
  const firstTimestamp = (await stat(scene)).mtimeMs;
  assert.equal(await cachedEngineWorkspace(source, data, signal), first);
  assert.equal((await stat(scene)).mtimeMs, firstTimestamp);

  await writeFile(path.join(source, "src", "sample.ts"), "updated");
  await writeFile(path.join(source, "build-id"), "build 2");
  const next = await cachedEngineWorkspace(source, data, signal);
  assert.notEqual(next, first);
  assert.equal(await readFile(path.join(next, "src", "sample.ts"), "utf8"), "updated");
  await assert.rejects(stat(first), { code: "ENOENT" });
  assert.ok((await stat(path.join(source, "node_modules"))).isDirectory());
});

test("thumbnail copies preserve the picker filter and remain private", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dinoctor-thumbnail-copy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, "installed");
  const work = path.join(root, "work");
  const thumbs = path.join(source, "picker", "thumbs");
  await mkdir(path.join(thumbs, "nested"), { recursive: true });
  await mkdir(path.join(thumbs, ".build"));
  const files = Array.from({ length: 10 }, (_, index) => `picture-${index}.jpg`);
  await Promise.all(files.map(file => writeFile(path.join(thumbs, file), file)));
  await writeFile(path.join(thumbs, "nested", "detail.jpg"), "nested");

  const abort = new AbortController();
  await copyEngineDirectory(source, work, abort.signal);
  const copy = path.join(work, "picker", "thumbs");
  assert.deepEqual((await readdir(copy)).sort(), [...files, "nested"].sort());
  assert.equal(await readFile(path.join(copy, "nested", "detail.jpg"), "utf8"), "nested");
  await writeFile(path.join(copy, files[0]), "worker change");
  assert.equal(await readFile(path.join(thumbs, files[0]), "utf8"), files[0]);
  abort.abort();
  await assert.rejects(copyEngineDirectory(source, path.join(root, "cancelled"), abort.signal), { name: "AbortError" });
});

test("copies the selected saved style without importing shared jobs or replacing local edits", async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), "dinoctor-style-copy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installed = path.join(root, "installed");
  const data = path.join(root, "project");
  const source = path.join(installed, "my-styles", "custom");
  await mkdir(source, { recursive: true });
  await writeFile(path.join(source, "manifest.json"), '{"id":"custom"}');
  await writeFile(path.join(installed, "job.json"), "an unrelated running job");
  const { signal } = new AbortController();
  await seedProjectStyle("custom", data, signal, installed);
  const home = path.join(data, "style-builder");
  const copied = path.join(home, "my-styles", "custom", "manifest.json");
  assert.equal(await readFile(copied, "utf8"), '{"id":"custom"}');
  assert.deepEqual(await readdir(home), ["my-styles"]);
  await writeFile(copied, '{"id":"custom","name":"Private change"}');
  await seedProjectStyle("custom", data, signal, installed);
  assert.match(await readFile(copied, "utf8"), /Private change/);
  assert.equal(await readFile(path.join(source, "manifest.json"), "utf8"), '{"id":"custom"}');
});

test("observing a ready worker does not claim an abandoned startup", async () => {
  let finishStartup;
  let released;
  const stopped = new Promise(resolve => { released = resolve; });
  const worker = { close: released };
  const session = createHeadlessSession(() => new Promise(resolve => { finishStartup = resolve; }), 5);
  const abort = new AbortController();
  const stoppedWaiting = assert.rejects(session.get(abort.signal), { name: "AbortError" });
  abort.abort();
  await stoppedWaiting;
  finishStartup(worker);
  await Promise.resolve();
  assert.equal(session.readyWorker, worker);
  await stopped;
  await session.close();
  assert.equal(session.phase, "idle");
});
