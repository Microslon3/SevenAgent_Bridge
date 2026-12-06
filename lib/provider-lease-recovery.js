// The Windows stdio launcher creates a receipt only after observing an empty Job Object.
import { lstatSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";

const RECEIPT_DIRECTORY = "provider-drain-receipts";
const RECEIPT_NAME = /^[a-f0-9]{64}\.empty$/;

export function providerDrainReceiptDirectory(dbPath) {
  return path.join(path.dirname(dbPath), RECEIPT_DIRECTORY);
}

export function validDrainSessionId(id) {
  return typeof id === "string" && /^[a-f0-9]{64}$/.test(id);
}

export function providerDrainReceiptPath(dbPath, sessionId) {
  return path.join(providerDrainReceiptDirectory(dbPath), sessionId + ".empty");
}

function removeReceipt(file) {
  try { unlinkSync(file); } catch { /* Missing or busy receipts can be cleaned on the next pass. */ }
}

function ownerHasExited(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error?.code === "ESRCH";
  }
}

export function reclaimDrainedProviderLeases(db, dbPath) {
  const dir = providerDrainReceiptDirectory(dbPath);
  let files;
  try {
    if (!lstatSync(dir).isDirectory()) return 0;
    files = new Set(readdirSync(dir).filter(name => RECEIPT_NAME.test(name)));
  } catch {
    return 0;
  }
  if (!files.size) return 0;

  const leases = db.prepare("SELECT lease_id, owner_instance_id, owner_pid, expires_at, drain_session_id FROM provider_leases WHERE drain_session_id <> ''").all();
  const remove = db.prepare(`
    DELETE FROM provider_leases
    WHERE lease_id = ? AND owner_instance_id = ? AND owner_pid = ? AND drain_session_id = ? AND expires_at <> ?
  `);
  const stillBound = new Set();
  let released = 0;
  for (const lease of leases) {
    if (!validDrainSessionId(lease.drain_session_id)) continue;
    const file = providerDrainReceiptPath(dbPath, lease.drain_session_id);
    const name = path.basename(file);
    if (!files.has(name)) continue;
    if (lease.expires_at === Number.MAX_SAFE_INTEGER || !ownerHasExited(lease.owner_pid)) {
      stillBound.add(name);
      continue;
    }
    let receipt;
    try { receipt = lstatSync(file); } catch { continue; }
    if (!receipt.isFile() || receipt.size !== 0) {
      stillBound.add(name);
      continue;
    }
    released += Number(remove.run(lease.lease_id, lease.owner_instance_id, lease.owner_pid,
      lease.drain_session_id, Number.MAX_SAFE_INTEGER).changes);
  }
  // The launcher writes only after the session job has drained. No further lease can
  // be created by that session, and a session identifier is never reused.
  for (const name of files) {
    if (!stillBound.has(name)) removeReceipt(path.join(dir, name));
  }
  return released;
}
