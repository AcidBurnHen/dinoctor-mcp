import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { awaitStartup } from "./headless.mjs";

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

export function createHeadlessSession(start, idleGrace = 1000) {
  let current;
  let closed = false;

  function stop(attempt) {
    if (attempt.stopping) return attempt.stopping;
    clearTimeout(attempt.idleTimer);
    attempt.controller.abort();
    attempt.stopping = attempt.startup.then(worker => worker.close(), () => undefined).finally(() => {
      if (current === attempt) current = undefined;
    });
    return attempt.stopping;
  }

  function begin() {
    const attempt = { controller: new AbortController(), waiting: 0, used: false };
    attempt.startup = start(attempt.controller.signal).then(worker => {
      attempt.worker = worker;
      return worker;
    }, error => {
      if (current === attempt && !attempt.stopping) current = undefined;
      throw error;
    });
    return attempt;
  }

  async function get(signal) {
    signal.throwIfAborted();
    if (closed) throw new Error("This headless MCP connection is shutting down.");
    if (current?.stopping) {
      await awaitStartup(current.stopping, signal);
      return get(signal);
    }
    const attempt = current ??= begin();
    clearTimeout(attempt.idleTimer);
    attempt.waiting++;
    try {
      const worker = await awaitStartup(attempt.startup, signal);
      signal.throwIfAborted();
      attempt.used = true;
      return worker;
    } finally {
      attempt.waiting--;
      if (current === attempt && !attempt.waiting && !attempt.used && !attempt.stopping) {
        attempt.idleTimer = setTimeout(() => {
          void stop(attempt).catch(error => console.error(`Dinoctor headless cleanup: ${error.message}`));
        }, idleGrace);
      }
    }
  }

  return {
    get,
    get readyWorker() { return current?.stopping ? undefined : current?.worker; },
    get phase() {
      if (!current) return "idle";
      if (current.stopping) return "stopping";
      return current.worker ? "ready" : "starting";
    },
    async close() {
      closed = true;
      if (current) await stop(current);
    },
  };
}
