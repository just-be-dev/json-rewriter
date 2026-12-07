import { describe, expect, test } from "bun:test";
import { JSONScanError, JSONScanner, type JSONPath, type JSONPathSegment, type JSONScanHandler } from "../index";

type ScanEvent =
  | ["objectStart" | "objectEnd" | "arrayStart" | "arrayEnd" | "null", JSONPathSegment[]]
  | ["string", JSONPathSegment[], string]
  | ["number", JSONPathSegment[], number]
  | ["boolean", JSONPathSegment[], boolean];

const encoder = new TextEncoder();

/** Records events, joining each string's chunks and checking chunk invariants. */
function recorder(): { handler: JSONScanHandler; events: ScanEvent[]; chunks: string[] } {
  const events: ScanEvent[] = [];
  const chunks: string[] = [];
  let open: { path: string; parts: string[] } | undefined;
  const snap = (path: JSONPath) => [...path];
  const handler: JSONScanHandler = {
    objectStart: (path) => events.push(["objectStart", snap(path)]),
    objectEnd: (path) => events.push(["objectEnd", snap(path)]),
    arrayStart: (path) => events.push(["arrayStart", snap(path)]),
    arrayEnd: (path) => events.push(["arrayEnd", snap(path)]),
    null: (path) => events.push(["null", snap(path)]),
    boolean: (path, value) => events.push(["boolean", snap(path), value]),
    number: (path, raw) => {
      expect(typeof raw).toBe("string");
      events.push(["number", snap(path), Number(raw)]);
    },
    stringStart(path) {
      expect(open).toBeUndefined();
      open = { path: JSON.stringify(path), parts: [] };
    },
    stringChunk(path, text) {
      expect(open?.path).toBe(JSON.stringify(path));
      expect(text.length).toBeGreaterThan(0);
      open!.parts.push(text);
      chunks.push(text);
    },
    stringEnd(path) {
      expect(open?.path).toBe(JSON.stringify(path));
      events.push(["string", snap(path), open!.parts.join("")]);
      open = undefined;
    },
  };
  return { handler, events, chunks };
}

/** The event sequence implied by JSON.parse. Corpus avoids integer-like and duplicate keys, which JSON.parse reorders/merges. */
function expectedEvents(value: unknown, path: JSONPathSegment[] = [], out: ScanEvent[] = []): ScanEvent[] {
  if (value === null) {
    out.push(["null", [...path]]);
  } else if (typeof value === "string") {
    out.push(["string", [...path], value]);
  } else if (typeof value === "number") {
    out.push(["number", [...path], value]);
  } else if (typeof value === "boolean") {
    out.push(["boolean", [...path], value]);
  } else if (Array.isArray(value)) {
    out.push(["arrayStart", [...path]]);
    value.forEach((item, index) => expectedEvents(item, [...path, index], out));
    out.push(["arrayEnd", [...path]]);
  } else {
    out.push(["objectStart", [...path]]);
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      expectedEvents(item, [...path, key], out);
    }
    out.push(["objectEnd", [...path]]);
  }
  return out;
}

function scanChunks(chunks: (Uint8Array | string)[], options?: ConstructorParameters<typeof JSONScanner>[1]) {
  const rec = recorder();
  const scanner = new JSONScanner(rec.handler, options);
  for (const chunk of chunks) {
    scanner.write(chunk);
  }
  scanner.end();
  return { ...rec, scanner };
}

function scanThrows(chunks: (Uint8Array | string)[], options?: ConstructorParameters<typeof JSONScanner>[1]): JSONScanError {
  const scanner = new JSONScanner({}, options);
  try {
    for (const chunk of chunks) {
      scanner.write(chunk);
    }
    scanner.end();
  } catch (error) {
    expect(error).toBeInstanceOf(JSONScanError);
    expect(error).toBeInstanceOf(SyntaxError);
    return error as JSONScanError;
  }
  throw new Error(`Expected scan to fail: ${JSON.stringify(chunks.map((chunk) => (typeof chunk === "string" ? chunk : [...chunk])))}`);
}

function byteSplits(bytes: Uint8Array): Uint8Array[][] {
  const splits: Uint8Array[][] = [];
  for (let at = 0; at <= bytes.length; at += 1) {
    splits.push([bytes.subarray(0, at), bytes.subarray(at)]);
  }
  const ones: Uint8Array[] = [];
  for (let at = 0; at < bytes.length; at += 1) {
    ones.push(bytes.subarray(at, at + 1));
  }
  splits.push(ones);
  return splits;
}

function textSplits(text: string): string[][] {
  const splits: string[][] = [];
  for (let at = 0; at <= text.length; at += 1) {
    splits.push([text.slice(0, at), text.slice(at)]);
  }
  splits.push(text.split(""));
  return splits;
}

const VALID_CORPUS: string[] = [
  "0",
  "-0",
  "  42  ",
  '"plain"',
  '""',
  "true",
  "false",
  "null",
  "\t\r\n null \n",
  "{}",
  "[]",
  "[{}, [], {\"a\": []}, [[]]]",
  '{"a":1,"b":[true,false,null],"c":{"d":"e"}}',
  ' { "nested" : { "deeper" : { "deepest" : [ 1 , [ 2 , [ 3 ] ] ] } } } ',
  "[0, -0, 1, -1, 1.5, -1.5, 0.25, 1e3, 1E3, 1e+3, 1e-3, -1.25e-10, 123456789012345678901234567890, 0e0, 0.0E-0]",
  '["héllo wörld", "日本語テキスト", "emoji 😀🎉👩‍👩‍👧", "mixed ascii and 𝄞 clef"]',
  '["\\"quoted\\"", "back\\\\slash", "\\/slash", "\\b\\f\\n\\r\\t", "tab\\tnew\\nline"]',
  '["\\u0041\\u00e9\\u65E5", "\\uD83D\\uDE00", "x\\ud83d\\ude00y\\uD834\\uDD1Ez", "\\u0000\\u001f"]',
  // Lone surrogates via escapes are accepted by JSON.parse.
  '["\\uD800", "\\uDC00", "a\\uDBFFb", "\\uDFFF\\uD800", "\\uD83D\\u0041"]',
  // Raw high surrogate followed by an escaped low surrogate forms a pair.
  '["😀\\uDE00", "\\uD83D😀"]',
  '{"key with spaces":1,"k\\"ey":2,"k\\\\ey":3,"\\u006b\\u0065\\u0079":4,"ünï":5,"😀":6,"":7,"new\\nline":8,"__proto__":9}',
  '{"a":{"b":{"c":[{"d":[null,{"e":"f"}]}]}},"g":[[[["deep"]]]]}',
  '["\\u2028\\u2029", "\u2028\u2029", "\u007f", "a\u0080b"]',
  '{"data":"' + "x".repeat(300) + '","after":"' + "é😀".repeat(40) + '"}',
];

const INVALID_CORPUS: string[] = [
  "",
  "   ",
  "[1,]",
  '{"a":1,}',
  "[,1]",
  '{"a" 1}',
  '{"a"::1}',
  '{"a":}',
  "{1:2}",
  "{'a':1}",
  '{"a":1 "b":2}',
  "[1 2]",
  "[1",
  '{"a":1',
  "{",
  "]",
  "}",
  "[}",
  '{"a":1]',
  "1 2",
  "{} []",
  '"a" "b"',
  "nulll",
  '"unterminated',
  '"unterminated\\',
  '"bad \\x escape"',
  '"bad \\u12 escape"',
  '"bad \\u12G4 escape"',
  '"\\U0041"',
  '"\\',
  '"\\u00',
  '"tab\there"',
  '"newline\nhere"',
  '"nul\u0000here"',
  "01",
  "-01",
  "00",
  "-",
  "--1",
  "+1",
  "1.",
  ".5",
  "1.e3",
  "1e",
  "1e+",
  "1e-",
  "0x10",
  "1.5.3",
  "Infinity",
  "-Infinity",
  "NaN",
  "tru",
  "fals",
  "nul",
  "True",
  "undefined",
  "[tru]",
  "[truex]",
  "\ufeff{}",
  "\u00a0{}",
  "/* comment */ {}",
];

describe("JSONScanner reference corpus", () => {
  test("valid corpus is accepted by JSON.parse", () => {
    for (const json of VALID_CORPUS) {
      expect(() => JSON.parse(json)).not.toThrow();
    }
  });

  test("invalid corpus is rejected by JSON.parse", () => {
    for (const json of INVALID_CORPUS) {
      expect(() => JSON.parse(json), json).toThrow();
    }
  });

  test("events match JSON.parse for whole, every 2-way byte split, and 1-byte chunks", () => {
    for (const json of VALID_CORPUS) {
      const expected = expectedEvents(JSON.parse(json));
      const bytes = encoder.encode(json);
      expect(scanChunks([bytes]).events).toEqual(expected);
      for (const chunks of byteSplits(bytes)) {
        const result = scanChunks(chunks);
        expect(result.events).toEqual(expected);
        expect(result.scanner.bytes).toBe(bytes.length);
      }
    }
  });

  test("events match JSON.parse for string input split at every code unit", () => {
    for (const json of VALID_CORPUS) {
      const expected = expectedEvents(JSON.parse(json));
      for (const chunks of textSplits(json)) {
        const result = scanChunks(chunks);
        expect(result.events).toEqual(expected);
        expect(result.scanner.bytes).toBe(json.length);
      }
    }
  });

  test("string chunks never split a surrogate pair", () => {
    const json = '["😀😀😀", "\\uD83D\\uDE00\\uD83D\\uDE00", "a😀b\\ud83d\\ude00c", "\\uD83D\\uDE00😀", "😀\\uD83D\\uDE00", "' + "\\uD83D\\uDE00".repeat(3) + '"]';
    const bytes = encoder.encode(json);
    const runs: (Uint8Array | string)[][] = [...byteSplits(bytes), ...textSplits(json)];
    for (const chunks of runs) {
      const { chunks: emitted } = scanChunks(chunks);
      for (const chunk of emitted) {
        expect(chunk.isWellFormed(), JSON.stringify(chunk)).toBe(true);
      }
    }
  });

  test("lone surrogate escapes are emitted as-is", () => {
    const { events } = scanChunks(['["\\uD800x", "\\uDC00"]']);
    expect(events[1]).toEqual(["string", [0], "\uD800x"]);
    expect(events[2]).toEqual(["string", [1], "\uDC00"]);
  });

  test("keys that stay on the path across writes are reported intact", () => {
    // Long (multi-block) and non-ASCII keys, each left open across many writes,
    // exercise the copy made when a key outlives the write that produced it.
    const keys = ["😀é" + "x".repeat(9000) + "\u00e9", "short", "ü".repeat(4097), "\uD83D\uDE00"];
    const decoded = keys.map((key) => JSON.parse(`"${key}"`) as string);
    const json = keys.map((key) => `{"${key}":`).join("") + "[true]" + "}".repeat(keys.length);
    const bytes = encoder.encode(json);
    const runs: (Uint8Array | string)[][] = [[json], [bytes], json.match(/[\s\S]{1,7}/g)!];
    const ones: Uint8Array[] = [];
    for (let at = 0; at < bytes.length; at += 1) ones.push(bytes.subarray(at, at + 1));
    runs.push(ones);
    for (const chunks of runs) {
      const paths: JSONPathSegment[][] = [];
      const scanner = new JSONScanner({ boolean: (path) => paths.push([...path]) });
      for (const chunk of chunks) scanner.write(chunk);
      scanner.end();
      expect(paths).toEqual([[...decoded, 0]]);
    }
  });

  test("number events receive the raw source text", () => {
    const raws: string[] = [];
    const scanner = new JSONScanner({ number: (_path, raw) => raws.push(raw) });
    scanner.write("[1.50, -0, 1E+2, 12");
    scanner.write("34e-1]");
    scanner.end();
    expect(raws).toEqual(["1.50", "-0", "1E+2", "1234e-1"]);
  });

  test("paths are reported for containers, keys and indices", () => {
    const seen: string[] = [];
    const log = (name: string) => (path: JSONPath) => seen.push(`${name} ${JSON.stringify(path)}`);
    const scanner = new JSONScanner({
      objectStart: log("{"),
      objectEnd: log("}"),
      arrayStart: log("["),
      arrayEnd: log("]"),
      stringStart: log("s"),
      number: log("n"),
    });
    scanner.write('{"a":[{"b":"c"},2],"d":{}}');
    scanner.end();
    expect(seen).toEqual([
      "{ []",
      '[ ["a"]',
      '{ ["a",0]',
      's ["a",0,"b"]',
      '} ["a",0]',
      'n ["a",1]',
      '] ["a"]',
      '{ ["d"]',
      '} ["d"]',
      "} []",
    ]);
  });

  test("long string values are streamed per write, not accumulated", () => {
    const chunks: string[] = [];
    const scanner = new JSONScanner({ stringChunk: (_path, text) => chunks.push(text) });
    scanner.write('{"blob":"aaaa');
    expect(chunks).toEqual(["aaaa"]);
    scanner.write("bbbb");
    expect(chunks).toEqual(["aaaa", "bbbb"]);
    scanner.write('cc\\n"}');
    expect(chunks).toEqual(["aaaa", "bbbb", "cc\n"]);
    scanner.end();
  });

  test("a leading UTF-8 byte order mark is skipped for byte input only", () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x5b, 0x5d]);
    for (const chunks of byteSplits(bytes)) {
      expect(scanChunks(chunks).events).toEqual([
        ["arrayStart", []],
        ["arrayEnd", []],
      ]);
    }
    expect(scanThrows([new Uint8Array([0xef, 0xbb, 0xbf, 0x20, 0x5d])]).offset).toBe(4);
    // Only one BOM, and only at the very start.
    expect(scanThrows([new Uint8Array([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x5b, 0x5d])]).offset).toBe(3);
    expect(scanThrows([new Uint8Array([0x20, 0xef, 0xbb, 0xbf, 0x5b, 0x5d])]).offset).toBe(1);
    expect(scanThrows(["\ufeff[]"]).offset).toBe(0);
  });
});

describe("JSONScanner invalid input", () => {
  test("rejects the invalid corpus whole, at every byte split, and in 1-byte chunks", () => {
    for (const json of INVALID_CORPUS) {
      if (json.startsWith("\ufeff")) {
        continue; // byte input strips a BOM like Response.json(); covered separately
      }
      const bytes = encoder.encode(json);
      scanThrows([bytes]);
      for (const chunks of byteSplits(bytes)) {
        scanThrows(chunks);
      }
    }
  });

  test("rejects the invalid corpus as string input at every split", () => {
    for (const json of INVALID_CORPUS) {
      for (const chunks of textSplits(json)) {
        scanThrows(chunks);
      }
    }
  });

  test("accepts exactly what JSON.parse accepts for randomly mutated documents", () => {
    // Deterministic xorshift PRNG so failures are reproducible.
    let seed = 0x9e3779b9;
    const random = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    const alphabet = '{}[]:,"\\ \t\n0123456789-+.eEtrufalsnx/bu\u0001é😀';
    const pick = (text: string) => text[Math.floor(random() * text.length)]!;
    let accepted = 0;
    let rejected = 0;

    for (let round = 0; round < 20000; round += 1) {
      let json = VALID_CORPUS[Math.floor(random() * VALID_CORPUS.length)]!;
      const edits = 1 + Math.floor(random() * 3);
      for (let edit = 0; edit < edits; edit += 1) {
        const at = Math.floor(random() * (json.length + 1));
        const op = random();
        if (op < 0.34) json = json.slice(0, at) + pick(alphabet) + json.slice(at);
        else if (op < 0.67) json = json.slice(0, at) + json.slice(at + 1);
        else json = json.slice(0, at) + pick(alphabet) + json.slice(at + 1);
      }

      let valid = true;
      try {
        JSON.parse(json);
      } catch {
        valid = false;
      }

      const split = Math.floor(random() * (json.length + 1));
      const chunks = [json.slice(0, split), json.slice(split)];
      if (valid) {
        accepted += 1;
        expect(() => scanChunks(chunks), JSON.stringify(json)).not.toThrow();
      } else {
        rejected += 1;
        scanThrows(chunks);
      }
    }
    expect(accepted).toBeGreaterThan(100);
    expect(rejected).toBeGreaterThan(100);
  });

  test("rejects invalid UTF-8 with byte offsets", () => {
    const cases: [number[], number][] = [
      [[0x22, 0x61, 0xff, 0x22], 2], // invalid byte
      [[0x22, 0xc0, 0x80, 0x22], 1], // overlong NUL
      [[0x22, 0xe0, 0x80, 0x80, 0x22], 1], // overlong 3-byte
      [[0x22, 0xed, 0xa0, 0x80, 0x22], 1], // encoded surrogate
      [[0x22, 0xf4, 0x90, 0x80, 0x80, 0x22], 1], // > U+10FFFF
      [[0x22, 0x61, 0x80, 0x22], 2], // stray continuation
      [[0x22, 0xe2, 0x82, 0x22], 1], // truncated sequence then quote
      [[0x22, 0xe2, 0x82], 1], // truncated at end of input
    ];
    for (const [input, offset] of cases) {
      const bytes = new Uint8Array(input);
      expect(scanThrows([bytes]).offset).toBe(offset);
      for (const chunks of byteSplits(bytes)) {
        expect(scanThrows(chunks).offset).toBe(offset);
      }
    }
  });

  test("reports offsets in bytes for byte input and code units for string input", () => {
    expect(scanThrows([encoder.encode('["é😀", ]')]).offset).toBe(11);
    expect(scanThrows(['["é😀", ]']).offset).toBe(8);
    expect(scanThrows([encoder.encode('{"a":'), encoder.encode("01}")]).offset).toBe(6);
    expect(scanThrows(['"abc']).offset).toBe(4);
    expect(scanThrows([""]).offset).toBe(0);
  });

  test("enforces maxDepth", () => {
    expect(() => scanChunks(["[[[]]]"], { maxDepth: 3 })).not.toThrow();
    expect(scanThrows(["[[[[]]]]"], { maxDepth: 3 }).message).toContain("depth");
    expect(scanThrows(['{"a":{"b":{"c":{}}}}'], { maxDepth: 3 }).message).toContain("depth");
    expect(() => scanChunks(["[".repeat(512) + "]".repeat(512)])).not.toThrow();
    expect(scanThrows(["[".repeat(513) + "]".repeat(513)]).offset).toBe(512);
  });

  test("enforces maxKeyLength across chunks", () => {
    expect(() => scanChunks(['{"abcd":1}'], { maxKeyLength: 4 })).not.toThrow();
    expect(() => scanChunks(['{"\\u0061bcd":1}'], { maxKeyLength: 4 })).not.toThrow();
    expect(scanThrows(['{"abcde":1}'], { maxKeyLength: 4 }).message).toContain("key");
    expect(scanThrows(['{"abcde":1}'], { maxKeyLength: 4 }).offset).toBe(6);
    expect(scanThrows(['{"ab', "cdef", '":1}'], { maxKeyLength: 4 }).offset).toBe(6);
    expect(scanThrows(['{"abcd\\n":1}'], { maxKeyLength: 4 }).offset).toBe(7);
    expect(scanThrows(['{"ab', 'c', 'de":1}'], { maxKeyLength: 4 }).message).toContain("key");
    expect(scanThrows(['{"abcd\\n":1}'], { maxKeyLength: 4 }).message).toContain("key");
    // String values are not limited by maxKeyLength.
    expect(() => scanChunks(['{"k":"' + "v".repeat(100) + '"}'], { maxKeyLength: 4 })).not.toThrow();
  });

  test("enforces maxNumberLength across chunks", () => {
    expect(() => scanChunks(["[1234]"], { maxNumberLength: 4 })).not.toThrow();
    expect(scanThrows(["[12345]"], { maxNumberLength: 4 }).message).toContain("Number");
    expect(scanThrows(["[12", "3", "45]"], { maxNumberLength: 4 }).message).toContain("Number");
    expect(scanThrows(["12345"], { maxNumberLength: 4 }).message).toContain("Number");
  });

  test("enforces maxPathLength over the keys on the open path", () => {
    const limit = { maxPathLength: 6 };
    expect(() => scanChunks(['{"aaa":{"bbb":1}}'], limit)).not.toThrow();
    expect(scanThrows(['{"aaa":{"bbbb":1}}'], limit).message).toContain("path");
    // Error is raised while the key is still being read, across chunks.
    const split = scanThrows(['{"aaa":{"bb', 'bb":1}}'], limit);
    expect(split.message).toContain("path");
    expect(split.offset).toBe(12);
    // Closed members no longer count: aaa+bb, then ccc+ddd.
    expect(() => scanChunks(['{"aaa":{"bb":1},"ccc":{"ddd":1}}'], limit)).not.toThrow();
    expect(scanThrows(['{"aaa":{"bb":1},"ccc":{"ddd":1}}'], { maxPathLength: 5 }).message).toContain("path");
    // Array indices do not count, and neither do string values.
    expect(() => scanChunks(['{"aaa":[[0,{"bbb":"' + "v".repeat(100) + '"}]]}'], limit)).not.toThrow();
    // Escapes count as their decoded length.
    expect(() => scanChunks(['{"\\u0061aa":{"bbb":1}}'], limit)).not.toThrow();

    // Default: 65536 code units in total, even though each key fits maxKeyLength.
    const big = "k".repeat(40_000);
    expect(() => scanChunks([`{"${big}":1,"${big}x":2}`])).not.toThrow();
    expect(scanThrows([`{"${big}":{"${big}":1}}`]).message).toContain("path");
    expect(() => scanChunks(["{\"abcdefghijklmnop\":".repeat(511) + "1" + "}".repeat(511)])).not.toThrow();
  });

  test("rejects invalid options", () => {
    expect(() => new JSONScanner({}, { maxDepth: 0 })).toThrow(RangeError);
    expect(() => new JSONScanner({}, { maxKeyLength: 1.5 })).toThrow(RangeError);
    expect(() => new JSONScanner({}, { maxPathLength: -1 })).toThrow(RangeError);
  });

  test("a failed scanner keeps failing and an ended scanner rejects writes", () => {
    const scanner = new JSONScanner({});
    expect(() => scanner.write("[1,]")).toThrow(JSONScanError);
    expect(() => scanner.write("1")).toThrow(JSONScanError);
    expect(() => scanner.end()).toThrow(JSONScanError);

    const done = new JSONScanner({});
    done.write("1");
    done.end();
    expect(() => done.write(" ")).toThrow("already ended");
  });

  test("rejects a text chunk written inside an incomplete UTF-8 sequence", () => {
    const scanner = new JSONScanner({});
    scanner.write(new Uint8Array([0x22, 0xe2]));
    expect(() => scanner.write('"')).toThrow(JSONScanError);
  });

  test("a handler that throws undefined still fails the scanner", () => {
    let calls = 0;
    const scanner = new JSONScanner({
      number() {
        calls += 1;
        throw undefined;
      },
    });
    const thrown = (fn: () => void): { threw: boolean; value: unknown } => {
      try {
        fn();
        return { threw: false, value: "no exception" };
      } catch (value) {
        return { threw: true, value };
      }
    };
    expect(thrown(() => scanner.write("[1,"))).toEqual({ threw: true, value: undefined });
    expect(thrown(() => scanner.write("2]"))).toEqual({ threw: true, value: undefined });
    expect(thrown(() => scanner.end())).toEqual({ threw: true, value: undefined });
    expect(calls).toBe(1);
  });

  test("handler exceptions propagate out of write()", () => {
    const boom = new Error("boom");
    const scanner = new JSONScanner({
      number() {
        throw boom;
      },
    });
    expect(() => scanner.write("[1,")).toThrow(boom);
    expect(() => scanner.write("2]")).toThrow(boom);
  });
});

describe("JSONScanner.transform()", () => {
  function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
  }

  async function collect(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  test("passes bytes through unchanged while scanning", async () => {
    const json = '{"name":"wörld 😀","content":"' + "z".repeat(10_000) + '","n":[1,2,3]}';
    const bytes = encoder.encode(json);
    const chunks: Uint8Array[] = [];
    for (let at = 0; at < bytes.length; at += 7) {
      chunks.push(bytes.slice(at, at + 7));
    }

    let name = "";
    let contentLength = 0;
    const scanner = new JSONScanner({
      stringChunk(path, text) {
        if (path.length === 1 && path[0] === "name") name += text;
        if (path.length === 1 && path[0] === "content") contentLength += text.length;
      },
    });
    const output = await collect(streamOf(chunks).pipeThrough(scanner.transform()));
    expect(output).toEqual(bytes);
    expect(name).toBe("wörld 😀");
    expect(contentLength).toBe(10_000);
    expect(scanner.bytes).toBe(bytes.length);
  });

  test("errors the stream on invalid JSON", async () => {
    const scanner = new JSONScanner({});
    const stream = streamOf([encoder.encode('{"a":'), encoder.encode("1,}")]).pipeThrough(scanner.transform());
    await expect(collect(stream)).rejects.toBeInstanceOf(JSONScanError);
  });

  test("errors the stream on incomplete JSON at flush", async () => {
    const scanner = new JSONScanner({});
    const stream = streamOf([encoder.encode('{"a":"unterminated')]).pipeThrough(scanner.transform());
    await expect(collect(stream)).rejects.toBeInstanceOf(JSONScanError);
  });

  test("errors the stream when a handler throws", async () => {
    const scanner = new JSONScanner({
      boolean() {
        throw new Error("stop");
      },
    });
    const stream = streamOf([encoder.encode("[true]")]).pipeThrough(scanner.transform());
    await expect(collect(stream)).rejects.toThrow("stop");
  });
});

describe("JSONScanner linearity", () => {
  const CHUNK = 64 * 1024;

  function scanBigString(totalBytes: number, payload: Uint8Array, decodedPerPayload = payload.length): number {
    let emitted = 0;
    const scanner = new JSONScanner({
      stringChunk(_path, text) {
        emitted += text.length;
      },
    });
    const startedAt = performance.now();
    scanner.write('{"id":1,"content":"');
    for (let written = 0; written < totalBytes; written += payload.length) {
      scanner.write(payload);
    }
    scanner.write('"}');
    scanner.end();
    const elapsed = performance.now() - startedAt;
    expect(emitted).toBe(Math.ceil(totalBytes / payload.length) * decodedPerPayload);
    return elapsed;
  }

  function best(runs: number, fn: () => number): number {
    let min = Infinity;
    for (let i = 0; i < runs; i += 1) {
      min = Math.min(min, fn());
    }
    return min;
  }

  test("a single long string scales linearly with its size (cheap check)", () => {
    const payload = encoder.encode("A".repeat(CHUNK));
    scanBigString(2 * 1024 * 1024, payload); // warm up
    const small = best(3, () => scanBigString(4 * 1024 * 1024, payload));
    const large = best(3, () => scanBigString(16 * 1024 * 1024, payload));
    console.log(`scanner linearity: 4 MiB ${small.toFixed(1)}ms, 16 MiB ${large.toFixed(1)}ms, ratio ${(large / small).toFixed(2)}`);
    // Linear is ~4x; the old quadratic tokenizer would be ~16x. Floor the small
    // run at 2ms so timer granularity on very fast machines cannot fail this.
    expect(large).toBeLessThan(Math.max(small, 2) * 8);
  });

  test("escape-heavy and multi-byte strings also scale linearly (cheap check)", () => {
    const unit = "é😀\\n\\u00e9\\uD83D\\uDE00";
    const payload = encoder.encode(unit.repeat(2048));
    const decoded = (JSON.parse(`"${unit}"`) as string).length * 2048;
    scanBigString(1024 * 1024, payload, decoded); // warm up
    const small = best(3, () => scanBigString(2 * 1024 * 1024, payload, decoded));
    const large = best(3, () => scanBigString(8 * 1024 * 1024, payload, decoded));
    console.log(`scanner escape linearity: 2 MiB ${small.toFixed(1)}ms, 8 MiB ${large.toFixed(1)}ms, ratio ${(large / small).toFixed(2)}`);
    expect(large).toBeLessThan(Math.max(small, 2) * 8);
  });
});
