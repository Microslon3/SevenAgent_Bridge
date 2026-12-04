import { once } from "node:events";
import { Worker } from "node:worker_threads";

export async function startQueueBenchmarkWriter(dbPath, holdMs) {
  const state = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { parentPort, workerData: { dbPath, holdMs, state } } = require("node:worker_threads");
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE");
      db.exec("UPDATE opencode_jobs SET revision = revision + 100 WHERE job_id = (SELECT job_id FROM opencode_jobs LIMIT 1)");
      Atomics.store(state, 0, 1);
      parentPort.postMessage("locked");
      try { Atomics.wait(state, 0, 1, holdMs); }
      finally {
        db.exec("ROLLBACK");
        Atomics.store(state, 0, 2);
      }
    } finally { db.close(); }
  `, { eval: true, workerData: { dbPath, holdMs, state } });
  const exited = once(worker, "exit");
  try { await once(worker, "message"); }
  catch (error) {
    await exited.catch(() => {});
    throw error;
  }
  return {
    locked: () => Atomics.load(state, 0) === 1,
    async close() {
      Atomics.compareExchange(state, 0, 1, 0);
      Atomics.notify(state, 0);
      if ((await exited)[0] !== 0) throw new Error("SQLite benchmark writer failed.");
    },
  };
}
