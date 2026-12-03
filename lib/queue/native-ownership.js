// Consume the native acknowledgement and revoke its authorization before fallback.
import { randomUUID } from "node:crypto";
import path from "node:path";
import { NATIVE_CORE_REQUEST_TIMEOUT_MS } from "../native-core.js";

export async function runNativeQueueOwnership(db, runNativeCore, request, operation = "--queue-ownership-v1") {
  const sentAt = Date.now();
  const deadlineMs = sentAt + NATIVE_CORE_REQUEST_TIMEOUT_MS;
  if (!runNativeCore || (request.expiresAt && deadlineMs >= Date.parse(request.expiresAt))) return null;

  const database = db.prepare("PRAGMA database_list").all().find(entry => entry.name === "main")?.file;
  if (typeof database !== "string" || !path.isAbsolute(database)) return null;
  const attemptId = randomUUID();
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS queue_native_operations (
      attempt_id TEXT PRIMARY KEY, deadline_ms INTEGER NOT NULL, result_json TEXT
    ) WITHOUT ROWID`);
    // Let a suspended caller read an already committed acknowledgement after resuming.
    db.prepare("DELETE FROM queue_native_operations WHERE deadline_ms < ?").run(sentAt - 60 * 60 * 1000);
    db.prepare("INSERT INTO queue_native_operations (attempt_id, deadline_ms) VALUES (?, ?)").run(attemptId, deadlineMs);
  } catch {
    // The request has not been dispatched.
    return null;
  }
  try {
    await runNativeCore(operation, JSON.stringify({ database, attemptId, ...request }));
  } catch {
    // The acknowledgement in SQLite is authoritative even when the reply is lost.
  }
  const completed = db.prepare("DELETE FROM queue_native_operations WHERE attempt_id = ? RETURNING result_json").get(attemptId);
  return completed?.result_json ? JSON.parse(completed.result_json) : null;
}
