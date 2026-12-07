import { describe, expect, test } from "bun:test";
import { JSONScanError, JSONScanner } from "../index";

// Scanning a document dominated by one 64 MiB string must not accumulate the
// string: heap growth has to stay far below the document size. The document is
// generated chunk by chunk (one reused 64 KiB payload), so any growth measured
// here is retained by the scanner or its garbage, not by the test.
//
// JSC accounts string backing stores as "external" memory (outside heapUsed),
// so the gated metric is heapUsed + external, the JS-visible footprint.
//
// A control run whose handler deliberately keeps every chunk proves the
// measurement is sensitive enough to catch a scanner that buffers the string.

const CHUNK_SIZE = 64 * 1024;
const MiB = 1024 * 1024;
const STRING_BYTES = 64 * MiB;
// Live (post-GC) JS memory growth while mid-string: the scanner should hold about one
// chunk. Generous to absorb allocator/GC noise; buffering would be tens of MiB.
const MAX_LIVE_GROWTH = 8 * MiB;
// Peak JS memory growth without forced GC also includes uncollected per-chunk garbage.
const MAX_PEAK_GROWTH = STRING_BYTES / 4;
const MIN_CONTROL_LIVE_GROWTH = 16 * MiB;
// Live growth allowed while a deep path of short keys is open (see below).
const MAX_PATH_RETAINED = 8 * MiB;

interface Profile {
  name: string;
  durationMs: number;
  documentBytes: number;
  peakJS: number;
  peakLiveJS: number;
  peakRss: number;
  peakExternal: number;
}

function profile(name: string, retainChunks: boolean): Profile {
  const encoder = new TextEncoder();
  const payload = encoder.encode("QUJD".repeat(CHUNK_SIZE / 4));
  const kept: string[] = [];
  let emitted = 0;
  const scanner = new JSONScanner({
    stringChunk(path, text) {
      if (path[0] !== "content") return;
      emitted += text.length;
      if (retainChunks) kept.push(text);
    },
  });

  Bun.gc(true);
  const baseline = process.memoryUsage();
  const jsBytes = (usage: NodeJS.MemoryUsage) => usage.heapUsed + usage.external;
  let peakJS = 0;
  let peakRss = 0;
  let peakExternal = 0;
  let peakLiveJS = 0;
  const sample = () => {
    const current = process.memoryUsage();
    peakJS = Math.max(peakJS, jsBytes(current) - jsBytes(baseline));
    peakRss = Math.max(peakRss, current.rss - baseline.rss);
    peakExternal = Math.max(peakExternal, current.external - baseline.external);
  };
  const sampleLive = () => {
    Bun.gc(true);
    peakLiveJS = Math.max(peakLiveJS, jsBytes(process.memoryUsage()) - jsBytes(baseline));
  };

  const startedAt = performance.now();
  scanner.write(encoder.encode('{"id":"entry-1","content":"'));
  let chunks = 0;
  for (let written = 0; written < STRING_BYTES; written += payload.length) {
    scanner.write(payload);
    chunks += 1;
    sample();
    if (chunks % 128 === 0) {
      sampleLive(); // live set while the scanner is mid-string
    }
  }
  scanner.write(encoder.encode('"}'));
  scanner.end();
  const durationMs = performance.now() - startedAt;
  sample();
  sampleLive();

  expect(emitted).toBe(STRING_BYTES);
  expect(kept.length).toBe(retainChunks ? STRING_BYTES / CHUNK_SIZE : 0);

  return { name, durationMs, documentBytes: scanner.bytes, peakJS, peakLiveJS, peakRss, peakExternal };
}

function formatBytes(value: number): string {
  if (value >= MiB) return `${(value / MiB).toFixed(2)} MiB`;
  if (value >= 1024) return `${(value / 1024).toFixed(2)} KiB`;
  return `${value.toFixed(0)} B`;
}

describe("JSONScanner memory profile", () => {
  test(
    "keeps heap growth far below the document size for a 64 MiB string",
    () => {
      const scan = profile("scan (handler discards chunks)", false);
      const control = profile("control (handler keeps chunks)", true);

      console.table(
        [scan, control].map((result) => ({
          case: result.name,
          document: formatBytes(result.documentBytes),
          duration: `${result.durationMs.toFixed(1)}ms`,
          "peak heap+external +": formatBytes(result.peakJS),
          "peak live (post-GC) +": formatBytes(result.peakLiveJS),
          "peak rss +": formatBytes(result.peakRss),
          "peak external +": formatBytes(result.peakExternal),
        })),
      );

      expect(control.peakLiveJS).toBeGreaterThan(MIN_CONTROL_LIVE_GROWTH);
      expect(scan.peakLiveJS).toBeLessThan(MAX_LIVE_GROWTH);
      expect(scan.peakJS).toBeLessThan(MAX_PEAK_GROWTH);
    },
    60_000,
  );

  test(
    "does not retain whole input chunks through object keys on the open path",
    () => {
      // Each chunk is mostly whitespace and ends with one short key that stays
      // on the path (nested objects). A key kept as a slice of its decoded chunk
      // pins the whole chunk: before the fix these shapes held 60-87 MiB live.
      // Bun's post-GC figure is noisy by a few MiB (it drifts with the volume of
      // large buffers allocated, even without a scanner), so the gate uses the
      // median of three runs against a bound well below one chunk per level.
      const shapes = [
        { name: "64 levels x 1 MiB chunks", levels: 64, chunkSize: MiB },
        { name: "512 levels x 64 KiB chunks", levels: 512, chunkSize: 64 * 1024 },
      ];
      const rows: Record<string, string | number>[] = [];
      const medians: number[] = [];
      for (const shape of shapes) {
        const runs = [0, 1, 2].map(() => retainedWithNestedKeys(shape.levels, shape.chunkSize));
        for (const run of runs) {
          expect(run.depth).toBe(shape.levels);
        }
        const retained = median(runs.map((run) => run.retained));
        medians.push(retained);
        rows.push({
          case: shape.name,
          input: formatBytes(runs[0]!.bytes),
          "live JS + with path open (median of 3)": formatBytes(Math.max(0, retained)),
        });
      }
      console.table(rows);
      for (const retained of medians) {
        expect(retained).toBeLessThan(MAX_PATH_RETAINED);
      }
    },
    60_000,
  );

  test(
    "bounds the total key length held on the open path",
    () => {
      // Every key is within maxKeyLength, but nesting them would hold
      // depth x maxKeyLength. maxPathLength caps the sum, so the scanner fails
      // early instead. The control raises the cap to show the cost it prevents.
      const DEPTH = 256;
      const KEY_LENGTH = 65_536;
      const encoder = new TextEncoder();
      const key = "k".repeat(KEY_LENGTH - 6);
      const levelChunk = (level: number) => encoder.encode(`{"${key}${String(level).padStart(6, "0")}":`);

      const run = (maxPathLength?: number) => {
        const scanner = new JSONScanner({}, { maxDepth: DEPTH + 1, maxKeyLength: KEY_LENGTH, maxPathLength });
        Bun.gc(true);
        const baseline = liveJSBytes();
        let error: unknown;
        let levels = 0;
        try {
          for (; levels < DEPTH; levels += 1) {
            scanner.write(levelChunk(levels));
          }
        } catch (caught) {
          error = caught;
        }
        Bun.gc(true);
        const retained = liveJSBytes() - baseline;
        // Use the scanner after measuring so it is certainly live during the GC.
        return { error, levels, retained, bytes: scanner.bytes };
      };

      const pick = (runs: ReturnType<typeof run>[]) => {
        const sorted = [...runs].sort((a, b) => a.retained - b.retained);
        return sorted[1]!; // median of three
      };
      const limited = pick([run(), run(), run()]);
      const control = pick([run(Number.MAX_SAFE_INTEGER), run(Number.MAX_SAFE_INTEGER), run(Number.MAX_SAFE_INTEGER)]);

      console.table([
        { case: "default maxPathLength", "levels accepted": limited.levels, "live JS + (median of 3)": formatBytes(Math.max(0, limited.retained)) },
        { case: "control (unbounded path)", "levels accepted": control.levels, "live JS + (median of 3)": formatBytes(Math.max(0, control.retained)) },
      ]);

      expect(limited.error).toBeInstanceOf(JSONScanError);
      expect((limited.error as Error).message).toContain("path");
      expect(limited.levels).toBe(1);
      expect(limited.retained).toBeLessThan(4 * MiB);

      expect(control.error).toBeUndefined();
      expect(control.levels).toBe(DEPTH);
      expect(control.retained).toBeGreaterThan(8 * MiB);
    },
    60_000,
  );
});

function liveJSBytes(): number {
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.external;
}

/**
 * Writes `levels` chunks of `chunkSize` bytes, each all spaces except for one
 * nested key at the end (`{"key-…":`), so every key stays on the path. Returns
 * live JS growth (post-GC) while the whole path is open, then finishes the
 * document and reports the depth seen by the innermost value.
 */
function retainedWithNestedKeys(levels: number, chunkSize: number): { retained: number; depth: number; bytes: number } {
  const encoder = new TextEncoder();
  let depth = 0;
  const scanner = new JSONScanner({
    number(path) {
      depth = path.length;
    },
  });
  const chunkFor = (level: number) => {
    const key = encoder.encode(`{"key-number-${String(level).padStart(6, "0")}":`);
    const bytes = new Uint8Array(chunkSize).fill(0x20);
    bytes.set(key, chunkSize - key.length);
    return bytes;
  };

  Bun.gc(true);
  const baseline = liveJSBytes();
  for (let level = 0; level < levels; level += 1) {
    scanner.write(chunkFor(level));
  }
  Bun.gc(true);
  const retained = liveJSBytes() - baseline;
  scanner.write("1" + "}".repeat(levels));
  scanner.end();
  return { retained, depth, bytes: scanner.bytes };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}
