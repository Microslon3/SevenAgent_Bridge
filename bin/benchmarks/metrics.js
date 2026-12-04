import { createHash } from "node:crypto";

export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

export function digest(value) {
  return createHash("sha256").update(typeof value === "string" || Buffer.isBuffer(value)
    ? value : JSON.stringify(canonical(value))).digest("hex");
}

export function percentile(values, fraction) {
  const ordered = values.toSorted((a, b) => a - b);
  return ordered.length ? ordered[Math.ceil(ordered.length * fraction) - 1] : null;
}

export function parseIntegrationTiming(text) {
  const section = /(?:^|\n)Integration timing: total (\d+) ms\r?\n((?:  [^\r\n]+(?:\r?\n|$))*)/.exec(text);
  if (!section) return null;
  const phases = {};
  for (const [, name, ms, calls] of section[2].matchAll(/^  ([A-Za-z]+): (\d+) ms over (\d+) call\(s\)/gm)) {
    phases[name] = { ms: Number(ms), calls: Number(calls) };
  }
  return { totalMs: Number(section[1]), phases };
}

export function summarize(samples) {
  const groups = new Map();
  for (const sample of samples) {
    const { scenario, stage, outcome } = sample;
    const key = JSON.stringify([scenario, stage, outcome]);
    if (!groups.has(key)) groups.set(key, { scenario, stage, outcome, samples: [] });
    groups.get(key).samples.push(sample);
  }
  return [...groups.values()].map(({ samples, ...group }) => {
    const times = samples.map(sample => sample.elapsedMs);
    return { ...group, samples: samples.length, p50Ms: percentile(times, 0.5), p95Ms: percentile(times, 0.95),
      mismatches: samples.filter(sample => !sample.matched).length };
  });
}

export function equivalence(run) {
  return run.samples.map(({ scenario, stage, outcome, evidence, matched }) => ({ scenario, stage, outcome, evidence, matched }));
}

export function assertEquivalent(left, right) {
  if (!left.samples.every(sample => sample.matched) || !right.samples.every(sample => sample.matched)
    || digest(equivalence(left)) !== digest(equivalence(right))) {
    throw new Error("Benchmark cases and results are not equivalent.");
  }
}

export function compareReports(base, candidate) {
  if (base.version !== 1 || candidate.version !== 1 || digest(base.settings) !== digest(candidate.settings)) {
    throw new Error("Benchmark fixture settings must match.");
  }
  for (const field of ["platform", "osRelease", "arch", "node", "git", "cpuCount"]) {
    if (base.environment[field] !== candidate.environment[field]) throw new Error("Benchmark environments must match.");
  }
  if (!base.runs.length || base.runs.map(run => run.mode).sort().join() !== candidate.runs.map(run => run.mode).sort().join()) {
    throw new Error("Benchmark modes must match.");
  }
  return {
    version: 1,
    comparisons: base.runs.flatMap(left => {
      const right = candidate.runs.find(run => run.mode === left.mode);
      assertEquivalent(left, right);
      const newGroups = summarize(right.samples);
      return summarize(left.samples).map(({ p50Ms, p95Ms, ...group }, index) => {
        const next = newGroups[index];
        return { mode: left.mode, ...group, baseP50Ms: p50Ms, candidateP50Ms: next.p50Ms,
          baseP95Ms: p95Ms, candidateP95Ms: next.p95Ms,
          p50ChangePercent: p50Ms > 0 ? Math.round((next.p50Ms / p50Ms - 1) * 10000) / 100 : null };
      });
    }),
  };
}

export function treeMetrics(rows, rootPid) {
  const root = rows.find(row => row.pid === rootPid);
  if (!root) return null;
  const children = new Map();
  for (const row of rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const members = [root];
  const visited = new Set([rootPid]);
  let rssBytes = 0;
  for (const row of members) {
    rssBytes += row.rssBytes;
    for (const child of children.get(row.pid) || []) {
      if (visited.has(child.pid)) continue;
      visited.add(child.pid);
      members.push(child);
    }
  }
  return { processes: members.length, descendants: members.length - 1, rssBytes };
}
