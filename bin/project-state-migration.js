import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import sqlite, { DatabaseSync } from "node:sqlite";
import { createStateCrypto } from "../lib/state/crypto.js";
import { assertUnlinkedStatePath, checkPrivateProjectDirectory, lstatIfPresent } from "../lib/state/project-paths.js";

const databaseName = /\.(?:sqlite|sqlite3|db)$/i;
const sqliteJournal = /-(?:wal|shm|journal)$/i;
const isDatabaseJournal = file => sqliteJournal.test(file) && databaseName.test(file.replace(sqliteJournal, ""));
const tableExists = (db, table) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table));

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== "ESRCH"; }
}

async function inventory(root, relative = "") {
  const files = [];
  for (const name of await readdir(path.join(root, relative))) {
    const item = path.join(relative, name);
    const details = await lstat(path.join(root, item), { bigint: true });
    if (details.isDirectory()) {
      if (item === "worktrees" && (await readdir(path.join(root, item))).length) throw new Error("retained worktrees must be resolved first");
      const children = await inventory(root, item);
      files.push({ item, directory: true }, ...children);
    } else if (details.isFile() && details.nlink === 1n) files.push({ item, details });
    else throw new Error("source contains a link or unsupported filesystem entry");
  }
  return files;
}

export async function planProjectStateMigration(source, destination) {
  await assertUnlinkedStatePath(source);
  await assertUnlinkedStatePath(destination);
  if (await lstatIfPresent(destination)) throw new Error("Project state migration destination already exists. Review the external copy before retrying.");
  try {
    const files = await inventory(source);
    const names = new Set(files.filter(file => !file.directory).map(file => file.item));
    const databases = files.filter(({ directory, item }) => !directory && databaseName.test(item));
    for (const item of names) {
      const database = item.replace(sqliteJournal, "");
      if (item !== database && databaseName.test(database) && !names.has(database)) throw new Error("orphan SQLite journal in source");
    }
    return { source, destination, files, databases };
  } catch (error) {
    if (["retained worktrees must be resolved first", "source contains a link or unsupported filesystem entry", "orphan SQLite journal in source"].includes(error.message)) {
      throw new Error(`Project state migration inventory failed (${error.message}).`);
    }
    throw new Error("Project state migration inventory could not read the legacy state.");
  }
}

function assertIdleDatabase(db) {
  const bridgePids = tableExists(db, "bridge_instances")
    ? db.prepare("SELECT process_id AS pid FROM bridge_instances WHERE lease_expires_at > ?").all(new Date().toISOString()) : [];
  const providerPids = tableExists(db, "provider_leases")
    ? db.prepare("SELECT owner_pid AS pid FROM provider_leases WHERE expires_at > ?").all(Date.now()) : [];
  if ([...bridgePids, ...providerPids].some(({ pid }) => pidAlive(pid))) throw new Error("an active Bridge or provider process still holds a lease");
}

async function assertIdleWorkers(plan) {
  for (const { item, directory } of plan.files) {
    if (directory || path.dirname(item) !== "workers" || !item.endsWith(".json")) continue;
    const record = JSON.parse(await readFile(path.join(plan.source, item), "utf8"));
    if (pidAlive(record?.pid)) throw new Error("a queue worker process is still running");
  }
}

async function assertSourceFileUnchanged(root, { item, details }) {
  const file = path.join(root, item);
  await assertUnlinkedStatePath(file);
  const current = await lstat(file, { bigint: true });
  if (!current.isFile() || current.nlink !== 1n || current.dev !== details.dev || current.ino !== details.ino
    || current.size !== details.size || current.mtimeNs !== details.mtimeNs) throw new Error("legacy state changed during migration");
}

async function verifyCopiedState(plan) {
  const state = createStateCrypto({ effectiveBridgeStateDirectory: () => plan.destination,
    assertNoLinkedPath: assertUnlinkedStatePath, CONFIG: {} });
  const key = await lstatIfPresent(path.join(plan.destination, "queue-request.key"));
  if (key) await state.queueRequestKey();
  const auth = path.join(plan.destination, "opencode-data", "opencode", "auth.json");
  const authDetails = await lstatIfPresent(auth);
  if (authDetails) {
    if (authDetails.size > 1024 * 1024) throw new Error("V1 credential file exceeds its supported size");
    const credentials = JSON.parse(await readFile(auth, "utf8"));
    if (!credentials || typeof credentials !== "object" || Array.isArray(credentials)) throw new Error("V1 credential file cannot be read");
  }
  for (const { item } of plan.databases) {
    const db = new DatabaseSync(path.join(plan.destination, item), { readOnly: true });
    try {
      db.exec("PRAGMA trusted_schema = OFF");
      const result = db.prepare("PRAGMA quick_check").all();
      if (result.length !== 1 || result[0].quick_check !== "ok") throw new Error("SQLite snapshot failed its integrity check");
      const tables = [["opencode_jobs", "job_id"], ["opencode_pipelines", "pipeline_id"]];
      for (const [table, id] of tables) {
        if (!tableExists(db, table) || !db.prepare(`PRAGMA table_info(${table})`).all().some(column => column.name === "request_encrypted")) continue;
        const row = db.prepare(`SELECT ${id} AS id, request_encrypted FROM ${table} WHERE request_encrypted IS NOT NULL AND request_encrypted <> '' LIMIT 1`).get();
        if (row && !key) throw new Error("the queue request key is missing");
        if (row) await state.decryptQueueRequest(row.request_encrypted, row.id);
      }
    } finally { db.close(); }
  }
}

export async function migrateProjectState(plan, switchRegistration) {
  let phase = "queue shutdown";
  const locks = [];
  try {
    await assertIdleWorkers(plan);
    phase = "SQLite lock acquisition";
    for (const file of plan.databases) {
      await assertSourceFileUnchanged(plan.source, file);
      const db = new DatabaseSync(path.join(plan.source, file.item), { allowExtension: false });
      locks.push(db);
      db.exec("PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 0; BEGIN IMMEDIATE;");
      assertIdleDatabase(db);
    }
    phase = "destination reservation";
    // Reserve without overwriting even an empty directory created by another setup.
    await checkPrivateProjectDirectory(plan.destination, true, { exclusive: true });
    phase = "copy";
    for (const file of plan.files) {
      const { item } = file;
      const target = path.join(plan.destination, item);
      const source = path.join(plan.source, item);
      if (file.directory) { await mkdir(target, { mode: 0o700 }); continue; }
      if (item === "installation-manifest.json" || isDatabaseJournal(item)) continue;
      if (databaseName.test(item)) {
        const hasBackup = typeof sqlite.backup === "function";
        const db = new DatabaseSync(source, { readOnly: hasBackup, allowExtension: false });
        try {
          db.exec("PRAGMA trusted_schema = OFF");
          if (hasBackup) {
            await sqlite.backup(db, target);
          } else {
            // Node 22.13 has no backup API. The held write lock prevents new commits
            // while this connection fully checkpoints the WAL and we copy the database.
            const { busy, log, checkpointed } = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
            if (busy || log !== checkpointed) throw new Error("SQLite database is locked (incomplete WAL checkpoint)");
            const details = await lstat(source, { bigint: true });
            if (details.dev !== file.details.dev || details.ino !== file.details.ino) throw new Error("legacy state changed during migration");
            await assertSourceFileUnchanged(plan.source, { item, details });
            await copyFile(source, target, constants.COPYFILE_EXCL);
            await assertSourceFileUnchanged(plan.source, { item, details });
          }
        } finally { db.close(); }
      } else {
        await assertSourceFileUnchanged(plan.source, file);
        await copyFile(source, target, constants.COPYFILE_EXCL);
        await assertSourceFileUnchanged(plan.source, file);
      }
      const handle = await open(target, "r+");
      try {
        if (process.platform !== "win32") await handle.chmod(0o600);
        await handle.sync();
      } finally { await handle.close(); }
    }
    phase = "verification";
    await verifyCopiedState(plan);
    const latest = await inventory(plan.source);
    const copiedNames = files => files.map(file => file.item).filter(item => !isDatabaseJournal(item));
    const before = copiedNames(plan.files), after = copiedNames(latest);
    if (before.length !== after.length || before.some((item, index) => item !== after[index])) throw new Error("legacy state changed during migration");
    for (const file of plan.files) {
      if (!file.directory && !databaseName.test(file.item) && !isDatabaseJournal(file.item)) await assertSourceFileUnchanged(plan.source, file);
    }
    phase = "registration";
    await switchRegistration();
  } catch (error) {
    const busy = /locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(String(error.message));
    throw new Error(`Project state migration failed during ${phase}${busy ? " (SQLite database is locked)" : ""}. The legacy state was retained. Review the migration destination and any installation recovery journal before retrying.`);
  } finally {
    for (const db of locks.reverse()) db.close();
  }
}
