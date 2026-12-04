export const MAX_PAYLOAD_STDIN_BYTES = 512 * 1024;

export function validPayloadStdin(text) {
  return text === undefined || (typeof text === "string" && Buffer.byteLength(text, "utf8") <= MAX_PAYLOAD_STDIN_BYTES);
}
