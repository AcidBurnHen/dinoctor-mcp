import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { projectDataDirectory } from "../src/headless.mjs";

const fixture = process.argv[2];
if (!fixture) throw new Error("Usage: node test/headless-integration.mjs <existing .dino file>");
const server = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const scratch = await mkdtemp(path.join(await realpath(os.tmpdir()), "dinoctor-integration-"));
const privateHeadless = path.join(scratch, "private-headless");
const clients = [];
const transports = new WeakMap();

async function connect(project) {
  const client = new Client({ name: "dinoctor-headless-integration", version: "1" });
  clients.push(client);
  const transport = new StdioClientTransport({
    command: process.execPath, args: [server, "--headless", project], env: { ...process.env, DINOCTOR_HEADLESS_HOME: privateHeadless }, stderr: "inherit",
  });
  transports.set(client, transport);
  await client.connect(transport);
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 210_000 });
  assert.equal(!!result.isError, false, `${name}: ${result.content[0]?.text}`);
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

const sessions = ["Project A", "Project  A"].map((filename, index) => ({
  project: path.join(scratch, `${filename}.dino`), scene: `Parallel integration scene ${index + 1}`,
}));
const firstProjectLock = ".Project A.dino.dinoctor-mcp.lock";

async function verify(session) {
  const { scenes } = await call(session.client, "get_project");
  assert.deepEqual(scenes.map(scene => scene.name).filter(name => sessions.some(s => s.scene === name)), [session.scene]);
}

async function until(check, label) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

try {
  for (const session of sessions) {
    await copyFile(fixture, session.project);
    session.client = await connect(session.project);
  }
  const cancelledScene = "Cancelled edit during headless startup";
  const cancelled = new AbortController();
  const firstEdit = assert.rejects(sessions[0].client.callTool({
    name: "add_scene", arguments: { name: cancelledScene, empty: true },
  }, undefined, { signal: cancelled.signal, timeout: 210_000 }));
  await until(async () => (await readdir(scratch)).includes(firstProjectLock), "first edit worker startup");
  cancelled.abort();
  await firstEdit;
  const openings = await Promise.allSettled(sessions.map(session => call(session.client, "open_dinoctor")));
  for (const result of openings) {
    if (result.status === "rejected") throw result.reason;
    assert.equal(result.value.ready, true);
  }
  const content = JSON.parse(await readFile(fixture, "utf8"));
  const customStyle = (content.project ?? content).style;
  if (/^[a-z0-9][a-z0-9_-]*$/i.test(customStyle ?? "")) {
    const installed = process.env.SCENE_BUILDER_HOME || path.join(os.homedir(), ".scene-builder");
    const manifest = path.join(installed, "my-styles", customStyle, "manifest.json");
    const info = await stat(manifest).catch(error => { if (error.code === "ENOENT") return undefined; throw error; });
    if (info?.isFile()) {
      const { styles } = await call(sessions[0].client, "my_styles");
      assert.ok(styles.some(style => style.id === customStyle));
      const library = await call(sessions[0].client, "library", { style: customStyle });
      assert.equal(library.style, customStyle);
    }
  }
  for (const session of sessions) {
    const data = projectDataDirectory(await realpath(session.project), privateHeadless);
    const settings = JSON.parse(await readFile(path.join(data, "settings.json"), "utf8"));
    assert.equal(settings.autosaveFolder, path.join(data, "autosaves"));
    assert.equal(settings.projectsFolder, path.join(data, "projects"));
  }
  const { scenes } = await call(sessions[0].client, "get_project");
  assert.ok(!scenes.some(scene => scene.name === cancelledScene));
  const edits = await Promise.allSettled(sessions.map(session => call(session.client, "add_scene", { name: session.scene, empty: true })));
  for (const result of edits) if (result.status === "rejected") throw result.reason;
  await Promise.all(sessions.map(verify));

  const competing = await connect(sessions[0].project);
  const lock = await competing.callTool({ name: "open_dinoctor", arguments: {} }, undefined, { timeout: 20_000 });
  assert.equal(lock.isError, true);
  assert.match(lock.content[0].text, /already holds/);
  const foreignSave = await sessions[0].client.callTool({ name: "save_project", arguments: { path: sessions[1].project } });
  assert.equal(foreignSave.isError, true);
  assert.match(foreignSave.content[0].text, /bound to/);

  const picture = path.join(scratch, "durable-media.svg");
  await writeFile(picture, '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>');
  await call(sessions[0].client, "upload", { path: picture, as: "media" });
  const firstData = projectDataDirectory(await realpath(sessions[0].project), privateHeadless);
  const assetDir = path.join(firstData, "assets");
  const engineCache = path.join(path.dirname(firstData), "engines");
  const [engineKey] = await readdir(engineCache).catch(error => { if (error.code === "ENOENT") return []; throw error; });
  const styleList = engineKey && path.join(engineCache, engineKey, "src", "picker", "styles", "mine-list.ts");
  const sourceTimestamp = styleList && (await stat(styleList)).mtimeMs;
  const assets = (await readdir(assetDir)).sort();
  assert.ok(assets.length > 0);

  await Promise.all(sessions.map(async session => {
    await call(session.client, "save_project");
    await call(session.client, "open_project", { path: session.project });
    await verify(session);
  }));
  await sessions[0].client.close();
  await until(async () => !(await readdir(scratch)).includes(firstProjectLock), "first project lock release");
  sessions[0].client = competing;
  assert.equal((await call(competing, "open_dinoctor")).ready, true);
  await verify(sessions[0]);
  assert.deepEqual((await readdir(assetDir)).sort(), assets);
  if (styleList) {
    assert.deepEqual(await readdir(engineCache), [engineKey]);
    assert.equal((await stat(styleList)).mtimeMs, sourceTimestamp);
  }

  const exportDir = path.join(scratch, "export");
  await mkdir(exportDir);
  const bundle = await call(competing, "collect_project", { folder: exportDir });
  assert.ok(bundle.count > 0);
  const contents = await readdir(bundle.path);
  const bundledFile = contents.find(file => file.endsWith(".dino"));
  assert.ok(bundledFile);
  assert.deepEqual(contents.sort(), [bundledFile, "Read me.txt", "files"].sort());
  assert.ok((await readdir(path.join(bundle.path, "files", "assets"))).some(name => assets.includes(name)));

  const incompletePath = path.join(scratch, "Uncollected.dino");
  await copyFile(sessions[0].project, incompletePath);
  const portable = [{ project: incompletePath, missing: true }, { project: path.join(bundle.path, bundledFile), missing: false }];
  await Promise.all(portable.map(async ({ project, missing }) => {
    const client = await connect(project);
    const opened = await call(client, "open_dinoctor");
    assert.equal(opened.missing_media.some(item => assets.includes(item.name)), missing);
  }));
  // The supervisor can finish cleanup after the client's stdio grace period.
  await Promise.all(clients.map(client => client.close()));
  await until(async () => !(await readdir(scratch)).some(file => file.endsWith(".dinoctor-mcp.lock")), "project lock release");

  const abrupt = await connect(sessions[0].project);
  const parentPid = transports.get(abrupt).pid;
  assert.ok(parentPid);
  const opening = assert.rejects(call(abrupt, "open_dinoctor"));
  const lockFile = path.join(scratch, firstProjectLock);
  const lockOwner = () => readFile(lockFile, "utf8").then(value => Number(value), error => {
    if (error.code !== "ENOENT") throw error;
    return 0;
  });
  await until(async () => (await lockOwner()) > 0, "supervisor project lock");
  assert.notEqual(await lockOwner(), parentPid);
  process.kill(parentPid, "SIGKILL");
  await opening;
  await until(async () => (await lockOwner()) === 0, "lock release after forced disconnect");
  console.log("Verified cancelled startup edits, concurrent editing, portable media, project locking and forced-disconnect cleanup.");
} finally {
  await Promise.allSettled(clients.map(client => client.close()));
  await rm(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
