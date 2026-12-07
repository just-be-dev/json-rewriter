# json-rewriter

A dependency-free streaming JSON rewriter in TypeScript using Web Streams, modeled after Cloudflare's `HTMLRewriter` API.

It processes one JSON document as a stream and emits minified JSON. For read-only extraction (pulling fields out of a document while it streams elsewhere), see [`JSONScanner`](#jsonscanner). It does not call `JSON.parse()` on the full body, so normal rewrites use bounded memory relative to nesting depth and current token size.

## Install

```bash
mise install
```

## Example

```ts
import { JSONRewriter } from "./index";

const response = await fetch("https://example.com/data.json");

const rewritten = new JSONRewriter()
  .on("$.users[*].email", {
    string(node) {
      node.replace(node.value.toLowerCase());
    },
  })
  .on("$..password", {
    value(node) {
      node.remove();
    },
  })
  .transform(response);
```

## API

```ts
new JSONRewriter()
  .on(selector, handler)
  .transform(response);
```

`transform()` returns a new `Response` with a streamed body. It preserves status, status text, and headers, but removes `content-length` because output size can change.

Handlers are synchronous in this version.

```ts
type JSONHandler = {
  value?(node): void;
  object?(node): void;
  array?(node): void;
  string?(node): void;
  number?(node): void;
  boolean?(node): void;
  null?(node): void;
  key?(node): void;
};
```

## Node Operations

All value nodes support:

```ts
node.replace(value);
node.remove();
```

Object nodes support static entry insertion:

```ts
object.prepend("before", true);
object.append("after", false);
```

Array nodes support static item insertion:

```ts
array.prepend(0);
array.append(99);
```

Key nodes support renaming:

```ts
key.rename("newName");
```

Removing the root value emits `null` so the output remains valid JSON.

## Selectors

Supported selector subset:

```txt
$                  root
$.user.name        object properties
$["user-name"]     quoted object properties
$.users[0]         array index
$.users[*]         array wildcard
$.*                direct child wildcard
$..id              recursive property match
```

Not supported yet:

```txt
[?()]              filters
[start:end]        slices
[-1]               negative indexes
```

Those require buffering or more complex stream semantics.

## Streaming Model

The rewriter tokenizes JSON incrementally with `TextDecoder`, tracks the current path and container stack, and writes normalized minified JSON. It does not preserve whitespace or original string escape style.

Bounded-memory operations include:

```ts
node.replace(value);
node.remove();
object.prepend(key, value);
object.append(key, value);
array.prepend(value);
array.append(value);
key.rename(name);
```

Subtree removal and replacement skip the incoming subtree token stream instead of buffering it.

Each string token is still held in full while it is read (handlers receive `node.value`), but a string spanning many chunks is scanned incrementally rather than rescanned on every chunk. Very large strings (tens of MiB) still pay for re-concatenating the token buffer per chunk; use `JSONScanner` when you only need to read them.

## JSONScanner

`JSONScanner` is a read-only, streaming validator/event scanner for a single JSON document. Use it when you need to look at a document (pull out a few fields, build search text) while it streams somewhere else, without ever holding it, or any one string value in it, in memory.

```ts
import { JSONScanner, JSONScanError, type JSONScanHandler } from "@just-be/json-rewriter";

const scanner = new JSONScanner(handler, {
  maxDepth: 512, // open objects/arrays
  maxKeyLength: 65536, // UTF-16 code units per key
  maxPathLength: 65536, // UTF-16 code units across all keys on the current path
  maxNumberLength: 1024, // characters per number
});
scanner.write(chunk); // Uint8Array (UTF-8) or string; throws JSONScanError on invalid JSON
scanner.end(); // throws if the document is empty or incomplete
scanner.bytes; // bytes (or UTF-16 code units, for string input) consumed so far
scanner.transform(); // TransformStream<Uint8Array, Uint8Array> that passes bytes through unchanged
```

```ts
type JSONPathSegment = string | number; // decoded object key or array index
type JSONPath = readonly JSONPathSegment[];

interface JSONScanHandler {
  objectStart?(path: JSONPath): void;
  objectEnd?(path: JSONPath): void;
  arrayStart?(path: JSONPath): void;
  arrayEnd?(path: JSONPath): void;
  stringStart?(path: JSONPath): void;
  stringChunk?(path: JSONPath, text: string): void; // zero or more per string
  stringEnd?(path: JSONPath): void;
  number?(path: JSONPath, raw: string): void; // source text, e.g. "1.50e3"
  boolean?(path: JSONPath, value: boolean): void;
  null?(path: JSONPath): void;
}

class JSONScanError extends SyntaxError {
  readonly offset: number; // byte offset (UTF-16 code unit offset for string input)
}
```

### Semantics

- **Strict JSON (RFC 8259).** Exactly one top-level value with optional surrounding whitespace. Structure, numbers, literals, escapes, unescaped control characters and UTF-8 validity are all checked; anything `JSON.parse` rejects is rejected, and anything it accepts is accepted, including lone `\uD800`-style surrogate escapes. Byte input may start with a UTF-8 byte order mark (skipped, as `Response.json()` does); string input may not (as with `JSON.parse`). Invalid UTF-8 is an error, not replaced with U+FFFD.
- **Paths.** Every event receives the path of the value it describes: `[]` for the root, `["messages", 3, "content"]` for nested values. Container start/end events get the container's own path. The array is reused and mutated between events, so copy it (`[...path]`) if you need to keep it.
- **Strings are streamed.** A string value produces `stringStart`, zero or more `stringChunk`s, then `stringEnd`. Chunks contain decoded text (escapes resolved) and arrive as input arrives: roughly one chunk per `write()` for a long string, never empty. A surrogate pair is never split across chunks, even when it is written as two `\uXXXX` escapes that straddle a chunk boundary; lone surrogates in the input are passed through as-is.
- **Keys and numbers are buffered.** A key is bounded by `maxKeyLength` (UTF-16 code units, default 65536) and a number by `maxNumberLength` (characters, default 1024). The keys of all enclosing objects stay on the path while you are inside them, so their combined length (including the key being read) is bounded by `maxPathLength` (UTF-16 code units, default 65536); without it a deep path could hold `maxDepth × maxKeyLength`. Sibling keys don't add up: a key leaves the path when its value ends. Exceeding any limit, or nesting deeper than `maxDepth` (default 512 open containers), throws `JSONScanError` at the offending character.
- **Handlers are synchronous.** An exception thrown by a handler propagates out of `write()`/`end()`, and from `transform()` it errors the stream. After any error the scanner is unusable: further calls rethrow the same error (whatever value was thrown, including `undefined`).
- `transform()` scans each chunk before enqueuing it unchanged, so downstream never receives bytes past the chunk that failed. Its `flush` calls `end()`, so a truncated document errors the stream. Use one scanner per document.

### Guarantees

- **Time is linear** in the input size, independent of how values straddle chunk boundaries. Nothing is rescanned. A single 64 MiB string in 64 KiB chunks scans at ~800 MiB/s on an M-series laptop (see `tests/scanner-performance.test.ts`).
- **Memory is bounded** by a sum, not a product: per-container state for up to `maxDepth` levels + about two chunks (the one being scanned, and the one a key or a held-back surrogate started in) + `maxPathLength` code units of keys (this also covers the key being read, so `maxKeyLength` adds nothing on top) + `maxNumberLength`. With the defaults that is a few hundred KiB beyond the input chunks. String values are never accumulated, and keys that stay on the path are copied when the write that produced them ends, so they cannot keep a large decoded chunk alive. Scanning a document holding a 64 MiB string grows JS memory by ~150 KiB, and 512 nested keys arriving one per 64 KiB chunk retain ~0 (see `tests/scanner-memory.test.ts`). Whatever your handlers retain is up to them.
- Only Web APIs (`TextDecoder`, `TransformStream`) are used, so it runs unchanged in Cloudflare Workers, browsers, Bun, Deno and Node.

### Example: extract metadata while streaming to storage

Store a large transcript entry in R2 while capturing a couple of short fields and a bounded preview of the text, without buffering the body:

```ts
import { JSONScanner } from "@just-be/json-rewriter";

const MAX_PREVIEW = 4096;
let id = "";
let role = "";
let preview = "";

const scanner = new JSONScanner({
  stringChunk(path, text) {
    if (path.length !== 1) return;
    if (path[0] === "id" && id.length < 256) id += text;
    else if (path[0] === "role" && role.length < 64) role += text;
    else if (path[0] === "content" && preview.length < MAX_PREVIEW) preview += text.slice(0, MAX_PREVIEW - preview.length);
  },
});

// Bytes flow through unchanged; invalid JSON errors the stream (and the upload).
// R2 needs a known length for a plain stream, so pass it through a FixedLengthStream.
const length = Number(request.headers.get("content-length"));
const { readable, writable } = new FixedLengthStream(length);
const piped = request.body!.pipeThrough(scanner.transform()).pipeTo(writable);
await Promise.all([env.BUCKET.put(key, readable), piped]);

console.log({ id, role, preview, bytes: scanner.bytes });
```

Or feed chunks yourself:

```ts
const scanner = new JSONScanner(handler);
for await (const chunk of response.body!) {
  scanner.write(chunk);
}
scanner.end();
```

## Test

```bash
mise run test
```

Run just the large-document performance test:

```bash
mise run perf
```

The scanner has its own always-on checks: a reference corpus compared against `JSON.parse` at every split point, a 64 MiB single-string linearity test (`tests/scanner-performance.test.ts`), and a 64 MiB single-string memory test with a buffering control (`tests/scanner-memory.test.ts`).

Memory profiling tests run as part of `mise run test`. They stream the same large document through representative rewrites, drain the output without buffering it, and report peak RSS, heap, external memory, ArrayBuffer memory, and retained RSS after GC. Run them on their own with:

```bash
mise run memory
```

You can make the memory profile fail when peak RSS growth exceeds a budget:

```bash
MEMORY_MAX_RSS_DELTA_MB=128 mise run memory
```

## Regression gate

CI runs a regression gate that fails when a change makes the rewriter meaningfully slower or starts buffering memory it used to stream:

```bash
mise run regression
```

It samples every scenario over many iterations and compares the medians against committed baselines in `regression/baselines.json`. To stay portable across machines (a CI runner is several times slower than a dev laptop), it never asserts on raw numbers — only on machine-independent ratios:

- **Performance** — each mutation case's throughput as a fraction of the pass-through rewrite measured in the same iteration. Pass-through runs the full tokenizer and serializer with no mutation work, so it tracks CPU speed and cancels out of the ratio.
- **Memory** — peak external memory as a fraction of the document size. Streaming keeps this near 1× (the live input); a regression that buffers the whole output pushes it toward 2×. Pass-through memory is reported but not gated — it is a reference point, not a cost we ship.

When you intentionally change performance characteristics, regenerate and commit the baselines:

```bash
mise run update-baselines
```

Tune it with `REGRESSION_ITERATIONS`, `REGRESSION_WARMUP`, `REGRESSION_PERF_TOLERANCE` (default `0.35`), `REGRESSION_MEMORY_TOLERANCE` (default `0.5`), and `REGRESSION_MEMORY_MIN_CEILING` (default `0.25`). The last sets a floor under the memory ceiling so streaming-drop cases — whose peak memory is a tiny, platform-dependent constant rather than a fraction of the document — are only flagged if they approach whole-document buffering.

## Benchmark

```bash
mise run bench
```

The performance test, memory profile, and benchmark download the `wrangler` npm packument on first run, cache it in `.benchdata`, and measure streaming rewrite behavior for pass-through and representative mutations. The benchmark reports mean, p50, p95, min, max, throughput, and output size. You can tune it with `--iterations`, `--warmup`, and `--chunk-size`:

```bash
mise run bench -- --iterations 25 --warmup 5 --chunk-size 32768
```

## Typecheck

```bash
mise run typecheck
```

This checks the repo with Bun types, then checks the published source (`index.ts` and its imports) against `tsconfig.lib.json`, which has no Bun or Node types and only the DOM lib, so `src/` stays usable from Cloudflare Workers.
