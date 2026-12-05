#!/usr/bin/env node
// Dinoctor's MCP server: lets an AI app on this computer (Claude Desktop, Claude Code, Cursor...) direct videos in
// the open Dinoctor app. It speaks MCP over stdio. Tools are in ./tools; most run inside the Dinoctor window.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { engineUp } from "./connect.mjs";
import { connectHeadless, createHeadlessSession } from "./headless-session.mjs";
import { collectProject, missingProjectMedia, projectArguments } from "./headless.mjs";
import { LOCAL } from "./tools/hints.mjs";
import { ALIAS_TOOLS, TOOLS } from "./tools/index.mjs";

export { TOOLS };

const [, , mode, project, ...extra] = process.argv;
const headless = mode === "--headless";
if (headless && (!project || extra.length)) throw new Error("Usage: dinoctor-mcp --headless <existing .dino file>");
const shutdownSignal = new AbortController();
const localTools = new Set(["how_to", "directing_guide"]);
const session = headless ? createHeadlessSession(signal => connectHeadless(project, signal)) : undefined;

const server = new McpServer(
  { name: "dinoctor", version: "0.2.0" },
  {
    instructions:
      "Dinoctor is a video app where you direct animated videos: a project has scenes, a scene has shots, and a shot has a place, a cast of characters and objects, actions, text, a camera move, lighting and a transition. Before making or changing a video, read directing_guide: it is how Dinoctor's editor directs, and Dinoctor videos follow it unless the person asks otherwise. Start with open_dinoctor, then get_project. Use library to see what each style offers before choosing ids. Name a shot with shot_id, or scene and shot indexes (left out: the shot on screen). After changes, use look_at_shot to see the shot and fix what's wrong. Tools that spend the person's credits return a price first and need confirm: true; always ask the person before confirming.",
  },
);

// Each tool has a name, description, zod input schema, annotations (hints, see tools/hints.mjs) and run, and the read
// tools a loose output shape. A tool returns either a ready MCP result ({ content: [...] }) or any value, sent as JSON
// text. Unknown arguments are kept (not dropped), so older argument names (like id or shotId for a shot) still work.
// Old tool names are registered too, but hidden from the list (tools/index.mjs).
const tools = [...TOOLS, ...ALIAS_TOOLS];
if (headless) tools.push({
  name: "collect_project",
  description: "Export the assigned project's saved .dino file and its referenced media as a portable folder. Save edits first with save_project. Returns the new folder and any missing media.",
  schema: { folder: z.string().describe("Absolute destination directory for the new portable project folder.") },
  annotations: LOCAL,
});

for (const t of tools) {
  const config = { description: t.description, inputSchema: z.looseObject(t.schema), annotations: t.annotations, ...(t.output ? { outputSchema: z.looseObject(t.output) } : {}) };
  server.registerTool(t.name, config, async (args, { signal }) => {
    try {
      let out;
      if (session && t.name === "status") {
        const worker = session.readyWorker;
        if (worker) {
          worker.assertRunning();
          out = await t.run(args ?? {});
        } else {
          const note = session.phase === "starting" ? "The headless editor is starting." :
            session.phase === "stopping" ? "The headless editor is stopping." : "This headless editor has not started yet.";
          out = { open: false, note };
        }
      } else if (session && !localTools.has(t.name)) {
        signal.throwIfAborted();
        shutdownSignal.signal.throwIfAborted();
        const alreadyReady = session.phase === "ready";
        const worker = await session.get(signal);
        worker.assertRunning();
        // The worker is already running. A disconnect must not launch the normal desktop app.
        if (t.name === "open_dinoctor") {
          if (alreadyReady && !(await engineUp()).page) throw new Error("The headless editor disconnected. Restart this MCP connection.");
          out = { opened: false, ready: true, missing_media: worker.missingMedia };
        } else if (t.name === "collect_project") {
          out = await collectProject(worker.project, args.folder, signal);
        } else {
          const scopedArgs = await projectArguments(t.name, args ?? {}, worker.project, project);
          signal.throwIfAborted();
          out = await t.run(scopedArgs);
          if (t.name === "open_project") out.missing_media = worker.missingMedia = await missingProjectMedia(worker.project, signal);
          if (t.name === "get_project" && worker.missingMedia.length) out.missing_media_at_open = worker.missingMedia;
        }
      } else {
        out = await t.run(args ?? {});
      }
      if (out && Array.isArray(out.content)) return out;
      const text = { content: [{ type: "text", text: typeof out === "string" ? out : JSON.stringify(out ?? null, null, 1) }] };
      return t.output && out && typeof out === "object" && !Array.isArray(out) ? { ...text, structuredContent: out } : text;
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] };
    }
  });
}

// The old names answer tools/call but aren't listed. The SDK has no switch for that, so its list answer is filtered.
// If a future SDK keeps its handlers elsewhere, the old names simply show in the list too (they still work).
const hidden = new Set(ALIAS_TOOLS.map((t) => t.name));
const handlers = server.server._requestHandlers;
const list = handlers instanceof Map ? handlers.get("tools/list") : undefined;
if (list) {
  handlers.set("tools/list", async (request, extra) => {
    const answer = await list(request, extra);
    return { ...answer, tools: answer.tools.filter((t) => !hidden.has(t.name)) };
  });
}

// The AI app closed its end. Close any worker before exiting, even if a tool is still running.
async function shutdown() {
  if (shutdownSignal.signal.aborted) return;
  shutdownSignal.abort();
  try {
    await session?.close();
  } catch (error) {
    console.error(`Dinoctor headless cleanup: ${error.message}`);
    process.exit(1);
  }
  process.exit(0);
}
process.stdin.once("end", shutdown);
if (headless) {
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
await server.connect(new StdioServerTransport());
