import { describe, expect, test } from "bun:test";
import { JSONScanner } from "../index";

// Large-string scanning cost. The traces use case is a JSON document dominated
// by one huge string (a base64 image or tool output) streamed in 64 KiB chunks.
// The document is generated chunk by chunk so the test itself holds only one
// 64 KiB payload, never the whole document.

const CHUNK_SIZE = 64 * 1024;
const MiB = 1024 * 1024;
const MAX_64_MIB_MS = 5_000;

function base64Payload(size: number): Uint8Array {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const bytes = new Uint8Array(size);
  let state = 12345;
  for (let i = 0; i < size; i += 1) {
    state = (state * 1103515245 + 12345) >>> 0;
    bytes[i] = alphabet.charCodeAt(state >>> 26);
  }
  return bytes;
}

function scanDocument(stringBytes: number, payload: Uint8Array): { durationMs: number; title: string } {
  const encoder = new TextEncoder();
  let title = "";
  let contentLength = 0;
  const scanner = new JSONScanner({
    stringChunk(path, text) {
      if (path[0] === "title") title += text;
      else if (path[0] === "content") contentLength += text.length;
    },
  });
  const startedAt = performance.now();
  scanner.write(encoder.encode('{"title":"Screenshot","type":"image","content":"'));
  for (let written = 0; written < stringBytes; written += payload.length) {
    scanner.write(payload);
  }
  scanner.write(encoder.encode('","tail":[1,2,3]}'));
  scanner.end();
  const durationMs = performance.now() - startedAt;
  expect(contentLength).toBe(stringBytes);
  return { durationMs, title };
}

function best(runs: number, fn: () => number): number {
  let min = Infinity;
  for (let i = 0; i < runs; i += 1) min = Math.min(min, fn());
  return min;
}

describe("JSONScanner large string performance", () => {
  test(
    "scans a 64 MiB string in 64 KiB chunks in linear time",
    () => {
      const payload = base64Payload(CHUNK_SIZE);
      expect(scanDocument(4 * MiB, payload).title).toBe("Screenshot"); // warm up

      const sizes = [16 * MiB, 64 * MiB];
      const timings = sizes.map((size) => best(3, () => scanDocument(size, payload).durationMs));
      const [t16, t64] = timings as [number, number];

      console.table(
        sizes.map((size, index) => ({
          string: `${size / MiB} MiB`,
          duration: `${timings[index]!.toFixed(1)}ms`,
          throughput: `${(size / MiB / (timings[index]! / 1000)).toFixed(0)} MiB/s`,
        })),
      );
      console.log(`64 MiB / 16 MiB time ratio: ${(t64 / t16).toFixed(2)} (linear = 4, quadratic = 16)`);

      expect(t64).toBeLessThan(MAX_64_MIB_MS);
      expect(t64).toBeLessThan(Math.max(t16, 5) * 6);
    },
    60_000,
  );
});
