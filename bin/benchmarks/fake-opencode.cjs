/* Offline CLI fixture. It has no provider or network client. */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { performance } = require("node:perf_hooks");
const { setTimeout: delay } = require("node:timers/promises");

const argv = process.argv.slice(2);
const roles = ["reviewer", "builder"];
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT || "{}");
const settings = JSON.parse(fs.readFileSync(path.join(__dirname, "fixture.json"), "utf8"));
const providerID = "benchmark";
const modelID = "fake-model";
const hash = data => crypto.createHash("sha256").update(data).digest("hex");
const line = obj => new Promise(resolve => process.stdout.write(JSON.stringify(obj) + "\n", resolve));

function metadata(name) {
  const profile = config.agent?.[name];
  const writer = name === "builder";
  const edit = writer ? Object.fromEntries([["*", "allow"], ...settings.forbiddenEdits.map(pattern => [pattern, "deny"])]) : "deny";
  const policy = profile?.permission || { external_directory: "deny", bash: "deny", task: "deny", edit, read: "allow",
    webfetch: "deny", websearch: "deny", skill: "deny" };
  const permission = Object.entries(policy).flatMap(([permission, rule]) =>
    (typeof rule === "string" ? [["*", rule]] : Object.entries(rule)).map(([pattern, action]) => ({ permission, pattern, action })));
  const tools = Object.fromEntries(["read", "glob", "grep", "edit", "write", "apply_patch", "bash", "task", "webfetch", "websearch", "skill"]
    .map(tool => [tool, !(["bash", "task", "webfetch", "websearch", "skill"].includes(tool)
      || (!writer && ["edit", "write", "apply_patch"].includes(tool)))]));
  if (profile) {
    permission.push({ permission: "external_directory", pattern: path.join(process.env.XDG_DATA_HOME, "opencode", "tool-output", "*"), action: "allow" });
    for (const key of Object.keys(tools)) tools[key] = Boolean(policy[key] && policy[key] !== "deny");
  }
  return { name, mode: "primary", model: { providerID, modelID }, variant: "high", temperature: 0,
    prompt: profile?.prompt || "Offline benchmark worker", permission, tools };
}

async function main() {
  if (argv[0] === "--fixture-child") {
    await delay(35000);
    return;
  }
  if (argv.includes("--version")) return console.log("1.18.32");
  if (argv.includes("list") && argv.includes("agent")) return console.log(roles.map(role => role + " (primary)").join("\n"));
  const debug = argv.indexOf("debug");
  if (debug >= 0 && argv[debug + 1] === "agent") return console.log(JSON.stringify(metadata(argv[debug + 2])));
  if (debug >= 0 && argv[debug + 1] === "config") return console.log(JSON.stringify(config));
  if (!argv.includes("run")) throw new Error("Unsupported fixture invocation");

  const task = fs.readFileSync(0, "utf8");
  const marker = /\bBENCH_(read|scoped|write|parallel|queue|stream|cancel)_(\d+)\b/.exec(task);
  if (!marker) throw new Error("Expected private fixture task");
  const [, scenario, sequence] = marker;
  const prefix = path.join(__dirname, "run-" + sequence);
  const started = Date.now();
  let child;
  if (scenario === "cancel") {
    child = spawn(process.execPath, [__filename, "--fixture-child"], { stdio: "ignore", windowsHide: true });
    await once(child, "spawn");
  }
  fs.writeFileSync(prefix + ".start", JSON.stringify({ started, pid: process.pid, childPid: child?.pid || 0 }));
  if (scenario === "cancel") {
    await once(child, "exit");
    return;
  }

  let providerMs = 0;
  let inputBytes = 0;
  const hold = scenario === "queue" ? settings.queueHoldMs : settings.providerDelayMs;
  const digestInput = scenario === "scoped" || scenario === "read" || scenario === "queue" || scenario === "parallel";
  let resultHash = hash("");
  if (digestInput) {
    const bytes = fs.readFileSync("read.txt");
    inputBytes = bytes.length;
    resultHash = hash(bytes);
    if (scenario === "scoped" && fs.existsSync("private.txt")) throw new Error("Scoped projection exposed a denied file");
  }
  if (scenario === "write") {
    const target = /\bBENCH_WRITE_PATH_(\d+)\b/.exec(task)?.[1];
    if (target === undefined) throw new Error("Missing fixture edit target");
    const update = "fixture edit " + settings.seed + "\n";
    fs.writeFileSync("write-" + target + ".txt", update);
    resultHash = hash(update);
  }

  const sessionID = "ses_benchmark";
  await line({ type: "step_start", sessionID });
  const gateStart = performance.now();
  if (task.includes("BENCH_GATE")) {
    const deadline = Date.now() + 18000;
    while (!fs.existsSync(prefix + ".release")) {
      if (Date.now() >= deadline) throw new Error("Queue fixture release timed out");
      await delay(25);
    }
  }
  const gateMs = performance.now() - gateStart;
  const providerStart = performance.now();
  await delay(hold);
  providerMs = performance.now() - providerStart;
  const streamStart = performance.now();
  const eventCount = scenario === "stream" ? settings.events : 1;
  let outputBytes = 0;
  for (let index = 0; index < eventCount; index++) {
    const event = { type: "step_finish", sessionID, part: { type: "step-finish", id: "p" + index, reason: "stop",
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 } };
    outputBytes += Buffer.byteLength(JSON.stringify(event) + "\n");
    await line(event);
  }
  const answer = { type: "text", sessionID, part: { type: "text", id: "tail", messageID: "m1", sessionID,
    text: "BENCH_RESULT_" + resultHash, time: { start: 1, end: 2 } } };
  outputBytes += Buffer.byteLength(JSON.stringify(answer) + "\n");
  await line(answer);
  fs.writeFileSync(prefix + ".done", JSON.stringify({ finished: Date.now(), inputBytes, outputBytes, eventCount, providerMs, gateMs,
    streamMs: performance.now() - streamStart, hash: resultHash }));
}
main().catch(() => { console.error("Offline OpenCode fixture failed."); process.exitCode = 2; });
