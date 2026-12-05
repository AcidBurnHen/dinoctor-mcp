import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./headless-supervisor.mjs", import.meta.url));

export async function connectHeadless(projectPath, signal) {
  signal.throwIfAborted();
  // Keep the worker owner alive if the MCP host forcibly terminates its stdio child.
  const supervisor = fork(entry, [projectPath], {
    detached: true, execArgv: [], windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const finished = new Promise(resolve => supervisor.once("close", resolve));
  const disconnect = () => { if (supervisor.connected) supervisor.disconnect(); };
  signal.addEventListener("abort", disconnect, { once: true });
  void finished.then(() => signal.removeEventListener("abort", disconnect));

  let failure;
  const started = new Promise((resolve, reject) => {
    supervisor.on("message", message => {
      if (message.type === "ready") resolve(message);
      else if (message.type === "error") failure = new Error(message.message);
    });
    supervisor.once("error", error => { failure = error; });
    void finished.then(() => reject(failure ?? new Error("The headless worker supervisor exited during startup.")));
  });

  const { project, port, missingMedia } = await started;
  signal.throwIfAborted();
  process.env.DINOCTOR_PORT = String(port);
  return {
    project,
    missingMedia,
    assertRunning() {
      if (failure) throw failure;
      if (!supervisor.connected || supervisor.exitCode !== null) throw new Error("The headless worker stopped. Restart this MCP connection.");
    },
    async close() {
      disconnect();
      await finished;
    },
  };
}
