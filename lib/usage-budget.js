import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { z } from "zod";

const dimensions = ["inputTokens", "outputTokens", "totalTokens", "costMicros", "attempts"];
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const balance = z.object({ inputTokens: positive.optional(), outputTokens: positive.optional(),
  totalTokens: positive.optional(), costMicros: positive.optional() }).strict();
export const usageBudgetSchema = z.object({
  currency: z.literal("USD").optional(),
  limits: balance.extend({ attempts: positive.optional() }),
  reserve: balance.optional(),
}).strict().refine(value => Object.values(value.limits).some(limit => limit !== undefined), "Specify at least one usage limit.")
  .refine(value => (value.limits.costMicros === undefined && value.reserve?.costMicros === undefined) || value.currency === "USD",
    "A monetary usage budget requires currency USD and integer microdollars.");

const nonnegative = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const tariffSchema = z.object({
  version: z.string().regex(/^[A-Za-z0-9._-]{1,80}$/),
  rates: z.record(z.object({ inputMicrosPerMillion: nonnegative, outputMicrosPerMillion: nonnegative }).strict()),
}).strict();

export function usageBudgetSettings(project, tariffs) {
  return {
    project: project === undefined ? null : usageBudgetSchema.parse(JSON.parse(project)),
    tariffs: tariffs === undefined ? null : tariffSchema.parse(JSON.parse(tariffs)),
  };
}

export const usageBudgetDay = (now = new Date()) => now.toISOString().slice(0, 10);
export const usageBudgetJobKey = idempotencyKey => `budget-${createHash("sha256").update(idempotencyKey).digest("hex")}`;
const emptyBalance = () => Object.fromEntries(dimensions.map(name => [name, 0]));
const sum = (left, right) => Object.fromEntries(dimensions.map(name => [name, left[name] + right[name]]));
const asStored = value => JSON.stringify(value ?? null);
const failure = (errorType, error, report) => ({ ok: false, errorType, error, ...(report ? { report } : {}) });
const jobPolicyChanged = report => failure("usage_budget_policy_changed", "The logical job already has a different usage policy.", report);
export const usageLedgerUnavailable = () => failure("usage_budget_unavailable", "Bridge could not verify the durable usage budget. Review its SQLite state before retrying.");

export function usageStep(line, parseEvent = JSON.parse) {
  let event;
  try { event = parseEvent(line); } catch { return null; }
  if (event?.type !== "step_finish") return null;
  const { part } = event;
  const sessionId = event.sessionID || part?.sessionID;
  const { input, output, reasoning = 0, cache = {} } = part?.tokens ?? {};
  const values = [input, output, reasoning, cache?.read ?? 0, cache?.write ?? 0];
  if (typeof sessionId !== "string" || !sessionId || typeof part?.id !== "string" || !part.id
    || values.some(value => !Number.isSafeInteger(value) || value < 0)) return { invalid: true };
  const inputTokens = input + values[3] + values[4];
  const outputTokens = output + reasoning;
  if (!Number.isSafeInteger(inputTokens + outputTokens)) return { invalid: true };
  const costMicros = Number.isFinite(part.cost) && part.cost > 0 ? Math.ceil(part.cost * 1_000_000) : 0;
  if (!Number.isSafeInteger(costMicros)) return { invalid: true };
  const eventKey = createHash("sha256").update(JSON.stringify([sessionId, part.id])).digest("hex");
  return { eventKey, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, costMicros, attempts: 1 };
}

function estimatedPrice(tokens, rate) {
  const numerator = BigInt(tokens.inputTokens) * BigInt(rate.inputMicrosPerMillion)
    + BigInt(tokens.outputTokens) * BigInt(rate.outputMicrosPerMillion);
  const micros = Number((numerator + 999_999n) / 1_000_000n);
  if (!Number.isSafeInteger(micros)) throw new Error("Tariff overflow");
  return micros;
}

function heldFor(row) {
  const spent = JSON.parse(row.spent_json);
  if (row.state === "settled") return spent;
  const reserved = JSON.parse(row.grant_json);
  return Object.fromEntries(dimensions.map(name => [name, Math.max(spent[name], reserved[name] ?? 0)]));
}

function totals(rows) {
  return rows.reduce((total, row) => sum(total, heldFor(row)), emptyBalance());
}

const schemas = `
  CREATE TABLE IF NOT EXISTS usage_budget_project (day TEXT PRIMARY KEY, policy_json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS usage_budget_jobs (job_id TEXT PRIMARY KEY, policy_json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS usage_budget_attempts (
    attempt_id TEXT PRIMARY KEY, job_id TEXT NOT NULL, day TEXT NOT NULL,
    provider TEXT NOT NULL, model TEXT NOT NULL, rate_json TEXT NOT NULL, state TEXT NOT NULL,
    grant_json TEXT NOT NULL, spent_json TEXT NOT NULL, steps INTEGER NOT NULL DEFAULT 0,
    reported_cost INTEGER NOT NULL DEFAULT 0, estimated_cost INTEGER NOT NULL DEFAULT 0,
    reported_steps INTEGER NOT NULL DEFAULT 0, estimated_steps INTEGER NOT NULL DEFAULT 0,
    unknown_steps INTEGER NOT NULL DEFAULT 0, invalid_evidence INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS usage_budget_attempts_job ON usage_budget_attempts(job_id);
  CREATE INDEX IF NOT EXISTS usage_budget_attempts_day ON usage_budget_attempts(day);
  CREATE TABLE IF NOT EXISTS usage_budget_events (attempt_id TEXT NOT NULL, event_key TEXT NOT NULL,
    PRIMARY KEY (attempt_id, event_key));
`;

function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* Preserve the original storage error. */ }
    throw error;
  }
}

export function hasUsageBudgetLedger(db) {
  const { count } = db.prepare(`SELECT count(*) AS count FROM sqlite_master WHERE type = 'table' AND name IN
    ('usage_budget_project', 'usage_budget_jobs', 'usage_budget_attempts', 'usage_budget_events')`).get();
  if (count && count !== 4) throw new Error("Incomplete usage budget ledger");
  return count === 4;
}

export function createUsageBudgetLedger(db) {
  if (!hasUsageBudgetLedger(db)) transaction(db, () => { if (!hasUsageBudgetLedger(db)) db.exec(schemas); });
  const jobRows = jobId => db.prepare("SELECT * FROM usage_budget_attempts WHERE job_id = ? ORDER BY rowid").all(jobId);
  const jobPolicy = jobId => db.prepare("SELECT policy_json FROM usage_budget_jobs WHERE job_id = ?").get(jobId)?.policy_json;
  const dayRows = day => db.prepare("SELECT * FROM usage_budget_attempts WHERE day = ?").all(day);
  const attempt = id => db.prepare("SELECT * FROM usage_budget_attempts WHERE attempt_id = ?").get(id);
  const project = (day = usageBudgetDay()) => {
    const row = db.prepare("SELECT policy_json FROM usage_budget_project WHERE day <= ? ORDER BY day DESC LIMIT 1").get(day);
    return row ? usageBudgetSchema.parse(JSON.parse(row.policy_json)) : null;
  };

  function report(jobId) {
    const rows = jobRows(jobId);
    const heldAndSpent = totals(rows);
    const spent = rows.reduce((total, row) => sum(total, JSON.parse(row.spent_json)), emptyBalance());
    const last = rows.at(-1);
    return {
      attempts: spent.attempts, spent, currency: "USD",
      held: Object.fromEntries(dimensions.map(name => [name, heldAndSpent[name] - spent[name]])),
      reportedCostMicros: rows.reduce((total, row) => total + row.reported_cost, 0),
      estimatedCostMicros: rows.reduce((total, row) => total + row.estimated_cost, 0),
      reportedPriceSteps: rows.reduce((total, row) => total + row.reported_steps, 0),
      estimatedPriceSteps: rows.reduce((total, row) => total + row.estimated_steps, 0),
      tariffVersions: [...new Set(rows.filter(row => row.estimated_steps > 0)
        .map(row => JSON.parse(row.rate_json)?.version).filter(Boolean))],
      unknownPriceSteps: rows.reduce((total, row) => total + row.unknown_steps, 0),
      uncertainAttempts: rows.filter(row => row.state === "uncertain").length,
      provider: last?.provider || "", model: last?.model || "", day: last?.day || "",
    };
  }

  function configureProject(policy, day = usageBudgetDay()) {
    return transaction(db, () => {
      const encoded = asStored(usageBudgetSchema.parse(policy));
      const current = db.prepare("SELECT policy_json FROM usage_budget_project WHERE day = ?").get(day);
      if (current && current.policy_json !== encoded) {
        return failure("usage_budget_policy_changed", "This project already has a different usage policy for the current UTC day.");
      }
      if (!current) db.prepare("INSERT INTO usage_budget_project VALUES (?, ?)").run(day, encoded);
      return { ok: true };
    });
  }

  function reserve({ jobId, job = null, day, route, rate = null }) {
    try {
      return transaction(db, () => {
        const storedPolicy = jobPolicy(jobId);
        const encoded = asStored(job ? usageBudgetSchema.parse(job) : null);
        if (storedPolicy !== undefined && storedPolicy !== encoded) return jobPolicyChanged(report(jobId));
        const projectPolicy = project(day);
        const existing = jobRows(jobId);
        if (!job && !projectPolicy && storedPolicy === undefined) return { ok: true, active: false };
        if (existing.some(item => item.state === "reserved")) {
          return failure("usage_budget_in_flight", "A previous attempt still holds the logical job's usage reservation.", report(jobId));
        }
        const jobUsage = totals(existing);
        const projectUsage = projectPolicy ? totals(dayRows(day)) : emptyBalance();
        const grant = {};
        for (const name of dimensions) {
          const remaining = Math.min((job?.limits[name] ?? Infinity) - jobUsage[name],
            (projectPolicy?.limits[name] ?? Infinity) - projectUsage[name]);
          const reserved = Math.min(remaining, job?.reserve?.[name] ?? Infinity, projectPolicy?.reserve?.[name] ?? Infinity);
          if (reserved <= 0) return failure("usage_budget_exhausted", `The remaining ${name} budget is exhausted.`, report(jobId));
          if (name === "attempts") grant[name] = 1;
          else if (Number.isFinite(reserved)) grant[name] = reserved;
        }
        if (grant.costMicros !== undefined && !rate) {
          return failure("usage_budget_price_unknown", "The approved provider and model have no versioned USD tariff for this monetary budget.", report(jobId));
        }
        if (storedPolicy === undefined) db.prepare("INSERT INTO usage_budget_jobs VALUES (?, ?)").run(jobId, encoded);
        const attemptId = randomUUID();
        db.prepare(`INSERT INTO usage_budget_attempts
          (attempt_id, job_id, day, provider, model, rate_json, state, grant_json, spent_json)
          VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`)
          .run(attemptId, jobId, day, route.provider, route.model, asStored(rate), asStored(grant), asStored(emptyBalance()));
        return { ok: true, active: true, attemptId, grant };
      });
    } catch { return usageLedgerUnavailable(); }
  }

  function observe(attemptId, step) {
    try {
      return transaction(db, () => {
        const row = attempt(attemptId);
        if (!row || row.state !== "reserved") return usageLedgerUnavailable();
        if (step.invalid) {
          db.prepare("UPDATE usage_budget_attempts SET invalid_evidence = 1 WHERE attempt_id = ?").run(attemptId);
          return failure("usage_budget_unavailable", "OpenCode emitted a billable step without usable usage evidence.");
        }
        const recorded = db.prepare("INSERT OR IGNORE INTO usage_budget_events VALUES (?, ?)").run(attemptId, step.eventKey);
        if (!recorded.changes) return { ok: true, duplicate: true, spent: JSON.parse(row.spent_json) };
        const rate = JSON.parse(row.rate_json);
        const reported = step.costMicros > 0 ? step.costMicros : 0;
        const estimated = !reported && rate ? estimatedPrice(step, rate) : 0;
        const spent = sum(JSON.parse(row.spent_json), { ...step, attempts: 0, costMicros: reported || estimated });
        spent.attempts = 1;
        if (Object.values(spent).some(value => !Number.isSafeInteger(value))) throw new Error("Usage overflow");
        db.prepare(`UPDATE usage_budget_attempts SET spent_json = ?, steps = steps + 1,
          reported_cost = reported_cost + ?, estimated_cost = estimated_cost + ?, reported_steps = reported_steps + ?,
          estimated_steps = estimated_steps + ?, unknown_steps = unknown_steps + ? WHERE attempt_id = ?`)
          .run(asStored(spent), reported, estimated, reported ? 1 : 0, !reported && rate ? 1 : 0, !reported && !rate ? 1 : 0, attemptId);
        const grant = JSON.parse(row.grant_json);
        const exhausted = dimensions.find(name => name !== "attempts" && spent[name] > grant[name]);
        const result = exhausted ? failure("usage_budget_exhausted", `The attempt reached its reserved ${exhausted} budget.`) : { ok: true };
        return { ...result, spent };
      });
    } catch { return usageLedgerUnavailable(); }
  }

  function settle(attemptId, { sent, accepted, confirmed, evidenceComplete = true }) {
    try {
      return transaction(db, () => {
        const row = attempt(attemptId);
        if (!row) return usageLedgerUnavailable();
        if (row.state !== "reserved" || !confirmed) return report(row.job_id);
        const spent = JSON.parse(row.spent_json);
        if (sent > 0) spent.attempts = 1;
        const complete = evidenceComplete && !row.invalid_evidence && sent === accepted && row.steps === sent;
        db.prepare("UPDATE usage_budget_attempts SET state = ?, spent_json = ? WHERE attempt_id = ?")
          .run(complete ? "settled" : "uncertain", asStored(spent), attemptId);
        return report(row.job_id);
      });
    } catch { return usageLedgerUnavailable(); }
  }

  return { configureProject, project, jobPolicy, reserve, observe, settle, report };
}

export async function resolveUsageBudget({ jobId, cwd, job, openLockDb, closeDb, statePath, dryRun = false,
  project = process.env.CODEX_OPENCODE_PROJECT_USAGE_BUDGET, tariffs = process.env.CODEX_OPENCODE_USAGE_TARIFFS }) {
  const explicit = Boolean(job) || project !== undefined;
  if (dryRun) {
    if (!explicit) return null;
    try { usageBudgetSettings(project, tariffs); return { ok: true }; }
    catch { return failure("usage_budget_policy_invalid", "The operator usage budget or tariff configuration is invalid."); }
  }
  if (!jobId || !cwd || !openLockDb) return explicit ? usageLedgerUnavailable() : null;
  let db;
  let stateExpected = explicit;
  try {
    if (!explicit && statePath) {
      stateExpected = true;
      const file = await statePath(cwd);
      const present = await lstat(file).catch(error => { if (error.code === "ENOENT") return null; throw error; });
      if (!present) return null;
    }
    db = await openLockDb(cwd);
    if (!explicit && !hasUsageBudgetLedger(db)) return null;
    const ledger = createUsageBudgetLedger(db);
    const day = usageBudgetDay();
    if (!explicit) {
      const storedPolicy = ledger.jobPolicy(jobId);
      if (storedPolicy !== undefined && storedPolicy !== asStored(null)) return jobPolicyChanged(ledger.report(jobId));
      if (!ledger.project(day)) return null;
    }
    let settings;
    try { settings = usageBudgetSettings(project, tariffs); }
    catch { return failure("usage_budget_policy_invalid", "The operator usage budget or tariff configuration is invalid."); }
    if (settings.project) {
      const configured = ledger.configureProject(settings.project, day);
      if (!configured.ok) return configured;
    }
    return { ok: true, jobId, cwd, job, settings, openLockDb, closeDb };
  } catch { return stateExpected || db ? usageLedgerUnavailable() : null; }
  finally { if (db) closeDb(db); }
}

function publicReport(report) {
  if (!report) return undefined;
  const counts = ({ inputTokens, outputTokens, totalTokens, ...rest }) => ({ inputCount: inputTokens, outputCount: outputTokens, totalCount: totalTokens, ...rest });
  return { ...report, spent: counts(report.spent), held: counts(report.held) };
}

export const usageBudgetRefusalResult = outcome => ({
  stdout: "", stderr: outcome.error, errorType: outcome.errorType, exitCode: outcome.errorType, agentNeverStarted: true,
  ...(outcome.report ? { usageBudget: publicReport(outcome.report) } : {}),
});

export async function startUsageBudgetAttempt(context, route, createEventReader = () => JSON.parse) {
  let db;
  let owned = false;
  try {
    db = await context.openLockDb(context.cwd);
    const ledger = createUsageBudgetLedger(db);
    const day = usageBudgetDay();
    if (context.settings.project) {
      const configured = ledger.configureProject(context.settings.project, day);
      if (!configured.ok) return configured;
    }
    const tariff = context.settings.tariffs;
    const key = `${route.provider}/${route.model}`;
    const rate = tariff && Object.hasOwn(tariff.rates, key) ? { ...tariff.rates[key], version: tariff.version } : null;
    const reservation = ledger.reserve({ jobId: context.jobId, job: context.job, day, route, rate });
    if (!reservation.ok || !reservation.active) return reservation;
    const { attemptId, grant } = reservation;
    const abort = new AbortController();
    const observed = new Set();
    let spent = emptyBalance();
    let stop = null;
    const stopWith = result => { if (!stop) { stop = result; abort.abort(); } };
    const liveParser = createEventReader();
    const readLine = (line, parseEvent = liveParser) => {
      const step = usageStep(line, parseEvent);
      if (!step || (step.eventKey && observed.has(step.eventKey))) return;
      const result = ledger.observe(attemptId, step);
      if (result.spent) {
        spent = result.spent;
        observed.add(step.eventKey);
      }
      if (!result.ok) stopWith(result);
    };
    owned = true;
    return {
      ok: true, active: true, signal: abort.signal, readLine,
      requestLimit() {
        const exhausted = dimensions.filter(name => name !== "attempts").find(name => spent[name] >= grant[name]);
        if (exhausted) stopWith(failure("usage_budget_exhausted", `The remaining ${exhausted} budget is exhausted.`));
        if (stop) return { ok: false };
        const maxOutput = Math.min((grant.outputTokens ?? Infinity) - spent.outputTokens,
          (grant.totalTokens ?? Infinity) - spent.totalTokens);
        return { ok: true, outputLimit: Number.isFinite(maxOutput) ? maxOutput : undefined };
      },
      finish(result, evidence, confirmed) {
        try {
          const parseEvent = createEventReader();
          for (const line of String(result?.stdout || "").split(/\r?\n/)) readLine(line, parseEvent);
          const settled = ledger.settle(attemptId, { sent: evidence.sent, accepted: evidence.accepted, confirmed,
            evidenceComplete: !result?.stdoutTruncated && stop?.errorType !== "usage_budget_unavailable" });
          if (settled.ok === false) stopWith(settled);
          const report = settled.ok === false ? undefined : publicReport(settled);
          if (report && evidence.accepted > 0) {
            report.observedProvider = evidence.provider;
            report.observedModel = evidence.model;
          }
          return { report, failure: stop };
        } finally { context.closeDb(db); }
      },
    };
  } catch { return usageLedgerUnavailable(); }
  finally { if (!owned && db) context.closeDb(db); }
}
