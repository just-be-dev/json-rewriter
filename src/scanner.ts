/**
 * Streaming, read-only JSON scanner.
 *
 * Validates one strict (RFC 8259) JSON document incrementally and reports it as
 * a flat sequence of synchronous events. String values are delivered in decoded
 * fragments as input arrives and are never accumulated, so memory stays bounded
 * by nesting depth + chunk size + the configured key/number limits, and time is
 * linear in the input size regardless of how values straddle chunk boundaries.
 *
 * Only Web-platform APIs (TextDecoder, TransformStream) are used so this runs in
 * Cloudflare Workers, browsers, Bun, Deno and Node.
 */

/** Object key (decoded) or array index. */
export type JSONPathSegment = string | number;

/**
 * Location of the current value. The scanner reuses and mutates one array, so a
 * path is only valid for the duration of the callback that received it; copy it
 * (`[...path]`) if you need to keep it.
 */
export type JSONPath = readonly JSONPathSegment[];

export interface JSONScanHandler {
  objectStart?(path: JSONPath): void;
  objectEnd?(path: JSONPath): void;
  arrayStart?(path: JSONPath): void;
  arrayEnd?(path: JSONPath): void;
  stringStart?(path: JSONPath): void;
  /** Decoded text (escapes resolved, surrogate pairs kept intact) of the current string value; zero or more calls. */
  stringChunk?(path: JSONPath, text: string): void;
  stringEnd?(path: JSONPath): void;
  number?(path: JSONPath, raw: string): void;
  boolean?(path: JSONPath, value: boolean): void;
  null?(path: JSONPath): void;
}

export interface JSONScannerOptions {
  /** Maximum number of simultaneously open objects/arrays. Default 512. */
  maxDepth?: number;
  /** Maximum decoded object key length in UTF-16 code units. Default 65536. */
  maxKeyLength?: number;
  /**
   * Maximum combined length, in UTF-16 code units, of the object keys on the
   * current path (all enclosing keys plus the one being read). Bounds what
   * nested keys can hold to this total instead of maxDepth x maxKeyLength.
   * Default 65536.
   */
  maxPathLength?: number;
  /** Maximum length of a number literal in characters. Default 1024. */
  maxNumberLength?: number;
}

export class JSONScanError extends SyntaxError {
  /**
   * Offset at which the error was detected: a UTF-8 byte offset into the input
   * for `Uint8Array` chunks, or a UTF-16 code unit offset for string chunks.
   */
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(`${message} at offset ${offset}`);
    this.name = "JSONScanError";
    this.offset = offset;
  }
}

const DEFAULT_MAX_DEPTH = 512;
const DEFAULT_MAX_KEY_LENGTH = 65536;
const DEFAULT_MAX_PATH_LENGTH = 65536;
const DEFAULT_MAX_NUMBER_LENGTH = 1024;

// Parser modes.
const M_VALUE = 0; // expecting a value
const M_ARRAY_FIRST = 1; // after '[': value or ']'
const M_OBJECT_FIRST = 2; // after '{': key or '}'
const M_KEY = 3; // after ',' in an object: key
const M_COLON = 4; // after a key: ':'
const M_AFTER = 5; // after a value inside a container: ',' or close
const M_DONE = 6; // root value complete: whitespace only
const M_STRING = 7; // inside a string (value or key)
const M_ESCAPE = 8; // after '\' inside a string
const M_UNICODE = 9; // inside a \uXXXX escape
const M_NUMBER = 10; // inside a number
const M_LITERAL = 11; // inside true/false/null

// Number grammar states (RFC 8259 section 6).
const N_MINUS = 0; // "-"
const N_ZERO = 1; // "0" or "-0"
const N_INT = 2; // integer digits
const N_DOT = 3; // "."
const N_FRAC = 4; // fraction digits
const N_EXP = 5; // "e" / "E"
const N_EXP_SIGN = 6; // "e+" / "e-"
const N_EXP_DIGITS = 7; // exponent digits

const KIND_OBJECT = 0;
const KIND_ARRAY = 1;

const LITERAL_TRUE = 0;
const LITERAL_FALSE = 1;
const LITERAL_NULL = 2;
const LITERAL_TEXT: readonly string[] = ["true", "false", "null"];

const CHAR_TAB = 0x09;
const CHAR_LF = 0x0a;
const CHAR_CR = 0x0d;
const CHAR_SPACE = 0x20;
const CHAR_QUOTE = 0x22;
const CHAR_PLUS = 0x2b;
const CHAR_COMMA = 0x2c;
const CHAR_MINUS = 0x2d;
const CHAR_DOT = 0x2e;
const CHAR_SLASH = 0x2f;
const CHAR_ZERO = 0x30;
const CHAR_ONE = 0x31;
const CHAR_NINE = 0x39;
const CHAR_COLON = 0x3a;
const CHAR_UPPER_E = 0x45;
const CHAR_OPEN_BRACKET = 0x5b;
const CHAR_BACKSLASH = 0x5c;
const CHAR_CLOSE_BRACKET = 0x5d;
const CHAR_LOWER_B = 0x62;
const CHAR_LOWER_E = 0x65;
const CHAR_LOWER_F = 0x66;
const CHAR_LOWER_N = 0x6e;
const CHAR_LOWER_R = 0x72;
const CHAR_LOWER_T = 0x74;
const CHAR_LOWER_U = 0x75;
const CHAR_OPEN_BRACE = 0x7b;
const CHAR_CLOSE_BRACE = 0x7d;

export class JSONScanner {
  private readonly handler: JSONScanHandler;
  private readonly maxDepth: number;
  private readonly maxKeyLength: number;
  private readonly maxPathLength: number;
  private readonly maxNumberLength: number;

  // The BOM is handled in write() rather than by the decoder because runtimes
  // disagree on stripping a BOM that is split across chunks.
  private readonly decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  private atDocumentStart = true;
  // Bytes of an incomplete UTF-8 sequence currently held inside the decoder.
  // Tracked only so error offsets can be reported in bytes.
  private readonly pendingBytes = new Uint8Array(3);
  private pendingLength = 0;

  private consumed = 0;
  // Offset of text[0] of the chunk being scanned, and whether offsets are bytes.
  private textBase = 0;
  private textIsBytes = false;
  private text = "";

  private mode = M_VALUE;
  private readonly path: JSONPathSegment[] = [];
  private readonly kinds: number[] = [];
  private readonly indices: number[] = [];
  private depth = 0;
  // Sum of the lengths of the string (key) segments currently in `path`.
  private pathKeyLength = 0;
  // path[detachedLength..] may hold keys sliced from the text of the current
  // write; scan() replaces them with copies before returning (see detachPath).
  private detachedLength = 0;

  // String state. For values `stringText` holds at most one write()'s worth of
  // decoded text (plus a held-back high surrogate); for keys it accumulates the
  // whole key, bounded by maxKeyLength.
  private inKey = false;
  private stringText = "";
  private unicodeValue = 0;
  private unicodeDigits = 0;

  private numberText = "";
  private numberState = N_MINUS;

  private literal = LITERAL_TRUE;
  private literalIndex = 0;

  // Kept separately from `failure` because a handler may throw any value,
  // including undefined.
  private failed = false;
  private failure: unknown = undefined;
  private ended = false;

  constructor(handler: JSONScanHandler, options: JSONScannerOptions = {}) {
    this.handler = handler;
    this.maxDepth = readLimit(options.maxDepth, DEFAULT_MAX_DEPTH, "maxDepth");
    this.maxKeyLength = readLimit(options.maxKeyLength, DEFAULT_MAX_KEY_LENGTH, "maxKeyLength");
    this.maxPathLength = readLimit(options.maxPathLength, DEFAULT_MAX_PATH_LENGTH, "maxPathLength");
    this.maxNumberLength = readLimit(options.maxNumberLength, DEFAULT_MAX_NUMBER_LENGTH, "maxNumberLength");
  }

  /** Bytes (or UTF-16 code units, for string input) consumed so far. */
  get bytes(): number {
    return this.consumed;
  }

  /** Feed bytes (UTF-8) or already-decoded text. Throws JSONScanError on invalid JSON. */
  write(chunk: Uint8Array | string): void {
    this.assertWritable();
    try {
      if (typeof chunk === "string") {
        if (this.pendingLength > 0) {
          throw new JSONScanError("Text chunk written inside an incomplete UTF-8 sequence", this.consumed - this.pendingLength);
        }
        this.textBase = this.consumed;
        this.textIsBytes = false;
        this.consumed += chunk.length;
        if (chunk.length > 0) {
          this.atDocumentStart = false;
        }
        this.scan(chunk);
      } else {
        const base = this.consumed - this.pendingLength;
        let text: string;
        try {
          text = this.decoder.decode(chunk, { stream: true });
        } catch {
          throw new JSONScanError("Invalid UTF-8", base + findInvalidUTF8(this.pendingBytes.subarray(0, this.pendingLength), chunk));
        }
        this.consumed += chunk.byteLength;
        this.updatePendingBytes(chunk);
        this.textBase = base;
        this.textIsBytes = true;
        if (this.atDocumentStart && text.length > 0) {
          // Like Response.json(), byte input may start with a UTF-8 BOM. Text
          // input may not (JSON.parse rejects it).
          this.atDocumentStart = false;
          if (text.charCodeAt(0) === 0xfeff) {
            text = text.slice(1);
            this.textBase += 3;
          }
        }
        this.scan(text);
      }
    } catch (error) {
      this.failed = true;
      this.failure = error;
      throw error;
    }
  }

  /** Completes the document; throws if it is incomplete or empty. */
  end(): void {
    this.assertWritable();
    try {
      try {
        this.decoder.decode();
      } catch {
        throw new JSONScanError("Truncated UTF-8 sequence", this.consumed - this.pendingLength);
      }
      this.pendingLength = 0;
      this.text = "";
      this.textBase = this.consumed;
      this.textIsBytes = false;

      if (this.mode === M_NUMBER) {
        this.finishNumber(0);
      }
      if (this.mode !== M_DONE) {
        throw new JSONScanError("Unexpected end of JSON input", this.consumed);
      }
      this.ended = true;
    } catch (error) {
      this.failed = true;
      this.failure = error;
      throw error;
    }
  }

  /**
   * Byte-transparent pass-through stream: chunks are scanned, then forwarded
   * unchanged. A scan (or handler) error errors the stream; flush calls end().
   * Use one scanner per document and call transform() at most once.
   */
  transform(): TransformStream<Uint8Array, Uint8Array> {
    return new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        this.write(chunk);
        controller.enqueue(chunk);
      },
      flush: () => {
        this.end();
      },
    });
  }

  private assertWritable(): void {
    if (this.failed) {
      throw this.failure;
    }
    if (this.ended) {
      throw new Error("JSONScanner has already ended");
    }
  }

  private scan(text: string): void {
    this.text = text;
    const length = text.length;
    const handler = this.handler;
    let i = 0;

    while (i < length) {
      switch (this.mode) {
        case M_STRING: {
          // Hot path: copy the longest run of ordinary characters in one slice.
          const start = i;
          let code = 0;
          while (i < length) {
            code = text.charCodeAt(i);
            if (code === CHAR_QUOTE || code === CHAR_BACKSLASH || code < CHAR_SPACE) {
              break;
            }
            i += 1;
          }
          if (i > start) {
            this.appendStringText(text.slice(start, i), start);
          }
          if (i === length) {
            break;
          }
          if (code === CHAR_QUOTE) {
            i += 1;
            this.finishString();
          } else if (code === CHAR_BACKSLASH) {
            i += 1;
            this.mode = M_ESCAPE;
          } else {
            throw this.error("Unescaped control character in string", i);
          }
          break;
        }

        case M_VALUE:
        case M_ARRAY_FIRST: {
          const code = text.charCodeAt(i);
          if (isWhitespace(code)) {
            i += 1;
            break;
          }
          if (code === CHAR_CLOSE_BRACKET && this.mode === M_ARRAY_FIRST) {
            i += 1;
            this.closeContainer();
            break;
          }
          i = this.beginValue(code, i);
          break;
        }

        case M_AFTER: {
          const code = text.charCodeAt(i);
          if (isWhitespace(code)) {
            i += 1;
            break;
          }
          const kind = this.kinds[this.depth - 1];
          if (code === CHAR_COMMA) {
            this.mode = kind === KIND_OBJECT ? M_KEY : M_VALUE;
          } else if (code === CHAR_CLOSE_BRACE && kind === KIND_OBJECT) {
            this.closeContainer();
          } else if (code === CHAR_CLOSE_BRACKET && kind === KIND_ARRAY) {
            this.closeContainer();
          } else {
            throw this.error(kind === KIND_OBJECT ? "Expected ',' or '}' after object member" : "Expected ',' or ']' after array element", i);
          }
          i += 1;
          break;
        }

        case M_OBJECT_FIRST:
        case M_KEY: {
          const code = text.charCodeAt(i);
          if (isWhitespace(code)) {
            i += 1;
            break;
          }
          if (code === CHAR_QUOTE) {
            this.inKey = true;
            this.stringText = "";
            this.mode = M_STRING;
          } else if (code === CHAR_CLOSE_BRACE && this.mode === M_OBJECT_FIRST) {
            this.closeContainer();
          } else {
            throw this.error(this.mode === M_KEY ? "Expected object key after ','" : "Expected object key or '}'", i);
          }
          i += 1;
          break;
        }

        case M_COLON: {
          const code = text.charCodeAt(i);
          if (isWhitespace(code)) {
            i += 1;
            break;
          }
          if (code !== CHAR_COLON) {
            throw this.error("Expected ':' after object key", i);
          }
          this.mode = M_VALUE;
          i += 1;
          break;
        }

        case M_ESCAPE: {
          const decoded = decodeSimpleEscape(text.charCodeAt(i));
          if (decoded !== undefined) {
            this.appendStringText(decoded, i);
            this.mode = M_STRING;
          } else if (text.charCodeAt(i) === CHAR_LOWER_U) {
            this.unicodeValue = 0;
            this.unicodeDigits = 0;
            this.mode = M_UNICODE;
          } else {
            throw this.error("Invalid escape sequence in string", i);
          }
          i += 1;
          break;
        }

        case M_UNICODE: {
          const digit = hexValue(text.charCodeAt(i));
          if (digit < 0) {
            throw this.error("Invalid \\u escape in string", i);
          }
          this.unicodeValue = this.unicodeValue * 16 + digit;
          this.unicodeDigits += 1;
          if (this.unicodeDigits === 4) {
            // Lone surrogates are accepted, as JSON.parse does. A pair written as
            // two escapes is joined in stringText before it is emitted.
            this.appendStringText(String.fromCharCode(this.unicodeValue), i);
            this.mode = M_STRING;
          }
          i += 1;
          break;
        }

        case M_NUMBER:
          i = this.scanNumber(i, i);
          break;

        case M_LITERAL: {
          const expected = LITERAL_TEXT[this.literal]!;
          if (text.charCodeAt(i) !== expected.charCodeAt(this.literalIndex)) {
            throw this.error(`Invalid literal, expected '${expected}'`, i);
          }
          i += 1;
          this.literalIndex += 1;
          if (this.literalIndex === expected.length) {
            if (this.literal === LITERAL_NULL) {
              handler.null?.(this.path);
            } else {
              handler.boolean?.(this.path, this.literal === LITERAL_TRUE);
            }
            this.valueDone();
          }
          break;
        }

        case M_DONE: {
          if (!isWhitespace(text.charCodeAt(i))) {
            throw this.error("Unexpected data after the JSON value", i);
          }
          i += 1;
          break;
        }
      }
    }

    // Flush this write's portion of a string value so it is never accumulated
    // across writes. A trailing high surrogate is held back in case its low half
    // arrives in the next write (only possible for string input or \u escapes).
    if (!this.inKey && (this.mode === M_STRING || this.mode === M_ESCAPE || this.mode === M_UNICODE)) {
      const pending = this.stringText;
      if (pending.length > 0) {
        const last = pending.charCodeAt(pending.length - 1);
        if (last >= 0xd800 && last <= 0xdbff) {
          if (pending.length > 1) {
            handler.stringChunk?.(this.path, pending.slice(0, -1));
            // A fresh one-unit string, so the held surrogate does not keep this
            // write's decoded text alive.
            this.stringText = String.fromCharCode(last);
          }
        } else {
          this.stringText = "";
          handler.stringChunk?.(this.path, pending);
        }
      }
    }
    this.detachPath();
    this.text = "";
  }

  /**
   * Keys stay on the path until their value ends, possibly for the rest of the
   * document. A key sliced from a decoded chunk shares that chunk's storage
   * (JSC and V8 both do this), so a deep path of short keys could pin
   * depth x chunk size. Keys that outlive the write that produced them are
   * replaced by copies here. Keys popped within the same write, the common
   * case, are never copied, and each key is copied at most once.
   */
  private detachPath(): void {
    const path = this.path;
    for (let index = this.detachedLength; index < path.length; index += 1) {
      const segment = path[index];
      if (typeof segment === "string") {
        path[index] = detachString(segment);
      }
    }
    this.detachedLength = path.length;
  }

  /** Starts the value whose first character is `code` at text[i]; returns the next index. */
  private beginValue(code: number, i: number): number {
    const handler = this.handler;
    let kind = -1;
    if (code === CHAR_OPEN_BRACE) {
      kind = KIND_OBJECT;
    } else if (code === CHAR_OPEN_BRACKET) {
      kind = KIND_ARRAY;
    } else if (
      code !== CHAR_QUOTE &&
      code !== CHAR_MINUS &&
      !(code >= CHAR_ZERO && code <= CHAR_NINE) &&
      code !== CHAR_LOWER_T &&
      code !== CHAR_LOWER_F &&
      code !== CHAR_LOWER_N
    ) {
      throw this.error("Expected a JSON value", i);
    }
    if (kind !== -1 && this.depth >= this.maxDepth) {
      throw this.error(`Maximum nesting depth of ${this.maxDepth} exceeded`, i);
    }

    // Array elements get their index segment; object members already pushed
    // their key when the key ended; the root has no segment.
    if (this.depth > 0 && this.kinds[this.depth - 1] === KIND_ARRAY) {
      const index = this.indices[this.depth - 1]!;
      this.indices[this.depth - 1] = index + 1;
      this.path.push(index);
    }

    if (kind === KIND_OBJECT) {
      handler.objectStart?.(this.path);
      this.pushContainer(KIND_OBJECT);
      this.mode = M_OBJECT_FIRST;
      return i + 1;
    }
    if (kind === KIND_ARRAY) {
      handler.arrayStart?.(this.path);
      this.pushContainer(KIND_ARRAY);
      this.mode = M_ARRAY_FIRST;
      return i + 1;
    }
    if (code === CHAR_QUOTE) {
      this.inKey = false;
      this.stringText = "";
      this.mode = M_STRING;
      handler.stringStart?.(this.path);
      return i + 1;
    }
    if (code === CHAR_LOWER_T || code === CHAR_LOWER_F || code === CHAR_LOWER_N) {
      this.literal = code === CHAR_LOWER_T ? LITERAL_TRUE : code === CHAR_LOWER_F ? LITERAL_FALSE : LITERAL_NULL;
      this.literalIndex = 1;
      this.mode = M_LITERAL;
      return i + 1;
    }
    this.numberText = "";
    this.numberState = code === CHAR_MINUS ? N_MINUS : code === CHAR_ZERO ? N_ZERO : N_INT;
    this.mode = M_NUMBER;
    return this.scanNumber(i, i + 1);
  }

  /** Continues the current number from text[i]; text[start, i) is already validated. */
  private scanNumber(start: number, i: number): number {
    const text = this.text;
    const length = text.length;
    let state = this.numberState;

    scan: while (i < length) {
      const code = text.charCodeAt(i);
      const isDigit = code >= CHAR_ZERO && code <= CHAR_NINE;
      switch (state) {
        case N_MINUS:
          if (code === CHAR_ZERO) state = N_ZERO;
          else if (code >= CHAR_ONE && code <= CHAR_NINE) state = N_INT;
          else throw this.error("Expected a digit after '-'", i);
          break;
        case N_ZERO:
          if (isDigit) throw this.error("Leading zeros are not allowed in numbers", i);
          if (code === CHAR_DOT) state = N_DOT;
          else if (code === CHAR_LOWER_E || code === CHAR_UPPER_E) state = N_EXP;
          else break scan;
          break;
        case N_INT:
          if (isDigit) break;
          if (code === CHAR_DOT) state = N_DOT;
          else if (code === CHAR_LOWER_E || code === CHAR_UPPER_E) state = N_EXP;
          else break scan;
          break;
        case N_DOT:
          if (!isDigit) throw this.error("Expected a digit after '.'", i);
          state = N_FRAC;
          break;
        case N_FRAC:
          if (isDigit) break;
          if (code === CHAR_LOWER_E || code === CHAR_UPPER_E) state = N_EXP;
          else break scan;
          break;
        case N_EXP:
          if (code === CHAR_PLUS || code === CHAR_MINUS) state = N_EXP_SIGN;
          else if (isDigit) state = N_EXP_DIGITS;
          else throw this.error("Expected a digit in exponent", i);
          break;
        case N_EXP_SIGN:
          if (!isDigit) throw this.error("Expected a digit in exponent", i);
          state = N_EXP_DIGITS;
          break;
        case N_EXP_DIGITS:
          if (isDigit) break;
          break scan;
      }
      i += 1;
    }

    this.numberState = state;
    if (this.numberText.length + (i - start) > this.maxNumberLength) {
      throw this.error(`Number exceeds maximum length of ${this.maxNumberLength}`, Math.min(i, start + this.maxNumberLength - this.numberText.length));
    }
    this.numberText += text.slice(start, i);
    if (i < length) {
      this.finishNumber(i);
    }
    return i;
  }

  /** Completes the current number; `i` is the index of the terminating character (for errors). */
  private finishNumber(i: number): void {
    const state = this.numberState;
    if (state !== N_ZERO && state !== N_INT && state !== N_FRAC && state !== N_EXP_DIGITS) {
      throw this.error("Incomplete number", i);
    }
    const raw = this.numberText;
    this.numberText = "";
    this.handler.number?.(this.path, raw);
    this.valueDone();
  }

  /**
   * Appends decoded text to the current string. `start` is the index in the
   * current text of the source of `fragment`: the start of a plain run, or the
   * last character of an escape (whose fragment is one code unit).
   */
  private appendStringText(fragment: string, start: number): void {
    const previous = this.stringText.length;
    this.stringText += fragment;
    if (this.inKey) {
      const length = previous + fragment.length;
      if (length > this.maxKeyLength) {
        throw this.error(`Object key exceeds maximum length of ${this.maxKeyLength}`, start + (this.maxKeyLength - previous));
      }
      const allowed = this.maxPathLength - this.pathKeyLength;
      if (length > allowed) {
        throw this.error(
          `Object keys on the current path exceed maximum total length of ${this.maxPathLength}`,
          start + Math.max(0, allowed - previous),
        );
      }
    }
  }

  private finishString(): void {
    const text = this.stringText;
    this.stringText = "";
    if (this.inKey) {
      this.inKey = false;
      // Still a slice of this write's text; detachPath() copies it if it is
      // still on the path when the write ends.
      this.path.push(text);
      this.pathKeyLength += text.length;
      this.mode = M_COLON;
      return;
    }
    if (text.length > 0) {
      this.handler.stringChunk?.(this.path, text);
    }
    this.handler.stringEnd?.(this.path);
    this.valueDone();
  }

  private pushContainer(kind: number): void {
    this.kinds[this.depth] = kind;
    this.indices[this.depth] = 0;
    this.depth += 1;
  }

  private closeContainer(): void {
    this.depth -= 1;
    if (this.kinds[this.depth] === KIND_OBJECT) {
      this.handler.objectEnd?.(this.path);
    } else {
      this.handler.arrayEnd?.(this.path);
    }
    this.valueDone();
  }

  /** A value just completed: drop its path segment and move to the parent's next state. */
  private valueDone(): void {
    if (this.depth === 0) {
      this.mode = M_DONE;
      return;
    }
    const segment = this.path.pop();
    if (typeof segment === "string") {
      this.pathKeyLength -= segment.length;
    }
    if (this.detachedLength > this.path.length) {
      this.detachedLength = this.path.length;
    }
    this.mode = M_AFTER;
  }

  private updatePendingBytes(chunk: Uint8Array): void {
    // The decoder accepted everything so far, so the tail of (pending + chunk)
    // is either complete or a valid prefix of one code point.
    const chunkLength = chunk.length;
    const total = this.pendingLength + chunkLength;
    const at = (fromEnd: number): number =>
      fromEnd < chunkLength ? chunk[chunkLength - 1 - fromEnd]! : this.pendingBytes[this.pendingLength - 1 - (fromEnd - chunkLength)]!;

    let continuation = 0;
    while (continuation < 3 && continuation < total && (at(continuation) & 0xc0) === 0x80) {
      continuation += 1;
    }
    let next = 0;
    if (continuation < total) {
      const lead = at(continuation);
      const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
      if (continuation + 1 < needed) {
        next = continuation + 1;
      }
    }
    const tail = new Uint8Array(next);
    for (let k = 0; k < next; k += 1) {
      tail[k] = at(next - 1 - k);
    }
    this.pendingBytes.set(tail);
    this.pendingLength = next;
  }

  private error(message: string, index: number): JSONScanError {
    return new JSONScanError(message, this.offsetAt(index));
  }

  private offsetAt(index: number): number {
    if (!this.textIsBytes) {
      return this.textBase + index;
    }
    return this.textBase + utf8Length(this.text, Math.min(index, this.text.length));
  }
}

function readLimit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer`);
  }
  return value;
}

const DETACH_BLOCK = 4096;

/**
 * Returns a copy of `text` that cannot keep a larger string alive. Slices share
 * their parent's storage in JSC and V8, and the common `(" " + text).slice(1)`
 * idiom does not help in JSC (slicing a rope inside one fiber returns a
 * substring of that fiber). Rebuilding the string from its code units always
 * allocates fresh storage; verified in Bun, Node and Deno, and covered by
 * tests/scanner-memory.test.ts.
 */
function detachString(text: string): string {
  const length = text.length;
  if (length === 0) {
    return "";
  }
  let copy = "";
  const codes: number[] = new Array<number>(Math.min(length, DETACH_BLOCK));
  for (let start = 0; start < length; start += DETACH_BLOCK) {
    const end = Math.min(start + DETACH_BLOCK, length);
    codes.length = end - start;
    for (let i = start; i < end; i += 1) {
      codes[i - start] = text.charCodeAt(i);
    }
    copy += String.fromCharCode.apply(null, codes);
  }
  return copy;
}

function isWhitespace(code: number): boolean {
  return code === CHAR_SPACE || code === CHAR_LF || code === CHAR_CR || code === CHAR_TAB;
}

function decodeSimpleEscape(code: number): string | undefined {
  switch (code) {
    case CHAR_QUOTE:
      return '"';
    case CHAR_BACKSLASH:
      return "\\";
    case CHAR_SLASH:
      return "/";
    case CHAR_LOWER_B:
      return "\b";
    case CHAR_LOWER_F:
      return "\f";
    case CHAR_LOWER_N:
      return "\n";
    case CHAR_LOWER_R:
      return "\r";
    case CHAR_LOWER_T:
      return "\t";
    default:
      return undefined;
  }
}

function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x37;
  if (code >= 0x61 && code <= 0x66) return code - 0x57;
  return -1;
}

/** UTF-8 byte length of text[0, end). Only used to report error offsets. */
function utf8Length(text: string, end: number): number {
  let bytes = 0;
  for (let i = 0; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < end) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * Index (relative to the start of `head`) of the first byte of the first invalid
 * UTF-8 sequence in head + tail, following the WHATWG decoder's rules. Only used
 * to report error offsets after the fatal TextDecoder has rejected the input.
 */
function findInvalidUTF8(head: Uint8Array, tail: Uint8Array): number {
  const total = head.length + tail.length;
  const at = (index: number): number => (index < head.length ? head[index]! : tail[index - head.length]!);
  let i = 0;
  while (i < total) {
    const lead = at(i);
    if (lead < 0x80) {
      i += 1;
      continue;
    }
    let needed: number;
    let lower = 0x80;
    let upper = 0xbf;
    if (lead >= 0xc2 && lead <= 0xdf) {
      needed = 1;
    } else if (lead >= 0xe0 && lead <= 0xef) {
      needed = 2;
      if (lead === 0xe0) lower = 0xa0;
      if (lead === 0xed) upper = 0x9f;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      needed = 3;
      if (lead === 0xf0) lower = 0x90;
      if (lead === 0xf4) upper = 0x8f;
    } else {
      return i;
    }
    for (let k = 1; k <= needed; k += 1) {
      if (i + k >= total) {
        return i; // incomplete; only reachable if the decoder disagreed with us
      }
      const byte = at(i + k);
      if (byte < (k === 1 ? lower : 0x80) || byte > (k === 1 ? upper : 0xbf)) {
        return i;
      }
    }
    i += needed + 1;
  }
  return total;
}
