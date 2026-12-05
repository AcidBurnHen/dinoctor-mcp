import assert from "node:assert/strict";
import { copyFile, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const fixture = process.argv[2];
if (!fixture) throw new Error("Usage: node test/headless-integration.mjs <existing .dino file>");
const server = fileURLToPath(new URL("../src/server.mjs", import.meta.url));
const scratch = await mkdtemp(path.join(await realpath(os.tmpdir()), "dinoctor-integration-"));
const clients = [];

async function connect(project) {
  const client = new Client({ name: "dinoctor-headless-integration", version: "1" });
  clients.push(client);
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [server, "--headless", project], env: process.env, stderr: "inherit",
  }));
  return client;
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 210_000 });
  assert.equal(!!result.isError, false, `${name}: ${result.content[0]?.text}`);
  return result.structuredContent ?? JSON.parse(result.content[0].text);
}

const sessions = ["A", "B"].map(label => ({
  project: path.join(scratch, `Project ${label}.dino`), scene: `Parallel integration scene ${label}`,
}));

async function verify(session) {
  const { scenes } = await call(session.client, "get_project");
  assert.deepEqual(scenes.map(scene => scene.name).filter(name => sessions.some(s => s.scene === name)), [session.scene]);
}

try {
  for (const session of sessions) {
    await copyFile(fixture, session.project);
    session.client = await connect(session.project);
  }
  const openings = await Promise.allSettled(sessions.map(session => call(session.client, "open_dinoctor")));
  for (const result of openings) {
    if (result.status === "rejected") throw result.reason;
    assert.equal(result.value.ready, true);
  }
  const edits = await Promise.allSettled(sessions.map(session => call(session.client, "add_scene", { name: session.scene, empty: true })));
  for (const result of edits) if (result.status === "rejected") throw result.reason;
  await Promise.all(sessions.map(verify));

  const competing = await connect(sessions[0].project);
  const lock = await competing.callTool({ name: "status", arguments: {} }, undefined, { timeout: 20_000 });
  assert.equal(lock.isError, true);
  assert.match(lock.content[0].text, /already holds/);
  const foreignSave = await sessions[0].client.callTool({ name: "save_project", arguments: { path: sessions[1].project } });
  assert.equal(foreignSave.isError, true);
  assert.match(foreignSave.content[0].text, /bound to/);

  const picture = path.join(scratch, "durable-media.svg");
  await writeFile(picture, '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>');
  await call(sessions[0].client, "upload", { path: picture, as: "media" });
  const assetDir = path.join(scratch, ".Project A.dino.dinoctor-mcp-data", "assets");
  const assets = (await readdir(assetDir)).sort();
  assert.ok(assets.length > 0);

  await Promise.all(sessions.map(async session => {
    await call(session.client, "save_project");
    await call(session.client, "open_project", { path: session.project });
    await verify(session);
  }));
  await sessions[0].client.close();
  sessions[0].client = competing;
  assert.equal((await call(competing, "open_dinoctor")).ready, true);
  await verify(sessions[0]);
  assert.deepEqual((await readdir(assetDir)).sort(), assets);
  // Send an explicit EOF so the stdio server can shut down its children before the test client exits.
  await Promise.all(clients.map(client => client.close()));
  assert.deepEqual((await readdir(scratch)).filter(file => file.endsWith(".dinoctor-mcp.lock")), []);
  console.log("Verified concurrent edits, separate saves, durable media, project locking and cleanup.");
} finally {
  await Promise.allSettled(clients.map(client => client.close()));
  await rm(scratch, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 });
}
