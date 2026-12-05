import { startHeadless } from "./headless.mjs";

const projectPath = process.argv[2];
if (!process.send || !projectPath) throw new Error("The headless worker requires an MCP parent process.");

const shutdownSignal = new AbortController();
const startup = startHeadless(projectPath, shutdownSignal.signal);

async function report(message) {
  if (process.connected) await new Promise(resolve => process.send(message, () => resolve()));
}

async function shutdown(code = 0) {
  if (shutdownSignal.signal.aborted) return;
  shutdownSignal.abort();
  try {
    const worker = await startup.catch(() => undefined);
    await worker?.close();
  } catch (error) {
    await report({ type: "error", message: `Dinoctor headless cleanup: ${error.message}` });
    code = 1;
  }
  process.exit(code);
}

process.once("disconnect", () => { void shutdown(); });
process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });

try {
  const worker = await startup;
  if (!shutdownSignal.signal.aborted) {
    await report({ type: "ready", project: worker.project, port: worker.port, missingMedia: worker.missingMedia });
    await worker.exited;
    if (!shutdownSignal.signal.aborted) worker.assertRunning();
  }
} catch (error) {
  if (!shutdownSignal.signal.aborted) {
    await report({ type: "error", message: error.message });
    await shutdown(1);
  }
}
