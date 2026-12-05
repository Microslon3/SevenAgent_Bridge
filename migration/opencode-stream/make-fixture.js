// Deterministic OpenCode event stream fixture shared by the JavaScript and Rust baselines.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const lines = [];
for (let index = 0; index < 1_000; index += 1) {
  lines.push(JSON.stringify({ type: "step_start", sessionID: "root" }));
  lines.push(JSON.stringify({ type: "tool_use", sessionID: "root", part: {
    tool: "read", state: { status: "completed", input: { filePath: `src/file-${index % 50}.js` }, output: `content-${index}` },
  } }));
  lines.push(JSON.stringify({ type: "text", sessionID: "root", part: {
    type: "text", id: `part-${index}`, messageID: "final", text: `step ${index}`, time: { end: index + 1 },
  } }));
  lines.push(JSON.stringify({ type: "step_finish", sessionID: "root", part: {
    tokens: { input: 10 + (index % 7), output: 2, reasoning: 1, cache: { read: 3, write: 0 } }, cost: 0.000001,
  } }));
  if (index % 10 === 0) {
    lines.push(JSON.stringify({ type: "message.updated", properties: { info: {
      role: "assistant", sessionID: "root", providerID: "demo", modelID: "review",
    } } }));
  }
}
const stdout = lines.join("\n");
writeFileSync(fileURLToPath(new URL("./bench-fixture.json", import.meta.url)), JSON.stringify({ stdout, maxAssistantResponseChars: 200_000 }));
console.log(`wrote ${lines.length} events, ${stdout.length} bytes`);
