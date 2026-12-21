/**
 * Splitting and reassembly of large messages for size-limited data channels.
 *
 * PeerJS rejects JSON-serialized messages larger than ~16 KB ("Message too big for JSON channel"),
 * while Raft can batch many log entries into a single AppendEntries message (e.g. when a follower
 * lags behind or a peer joins late). Without chunking such a message is dropped on every retry and
 * the follower can never catch up.
 *
 * Messages whose JSON is at most `chunkSize` characters are sent unchanged, so peers that do not
 * understand chunks still interoperate for ordinary traffic.
 */

/** Wire format of one chunk */
export interface MessageChunk {
  __dandelionChunk: 1;
  /** message id, unique per sender connection */
  id: number;
  /** chunk index */
  i: number;
  /** total number of chunks */
  n: number;
  /** slice of the message's JSON */
  d: string;
}

/**
 * Default chunk size in UTF-16 code units. Kept well below PeerJS's 16,300-byte limit so that even
 * multi-byte UTF-8 payloads and the chunk envelope fit.
 */
export const DEFAULT_CHUNK_SIZE = 4000;

export function isMessageChunk(data: unknown): data is MessageChunk {
  return (
    typeof data === 'object' &&
    data !== null &&
    (data as MessageChunk).__dandelionChunk === 1 &&
    typeof (data as MessageChunk).d === 'string'
  );
}

/** Length of a UTF-16 code unit (or surrogate pair) once JSON-escaped inside a string */
function escapedLength(
  json: string,
  i: number
): { units: number; length: number } {
  const c = json.charCodeAt(i);
  // JSON.stringify output is well-formed: control characters and lone surrogates are already
  // escaped, so a high surrogate is always followed by its low surrogate (keep the pair together)
  // and only quotes and backslashes grow when embedded in the chunk.
  if (c >= 0xd800 && c <= 0xdbff) return { units: 2, length: 2 };
  if (c === 0x22 || c === 0x5c) return { units: 1, length: 2 };
  return { units: 1, length: 1 };
}

/**
 * Split a message into wire messages: the message itself, or chunks of its JSON.
 *
 * Each chunk's slice is chosen so that, JSON-escaped inside the chunk envelope, it takes at most
 * `chunkSize` characters (quotes and backslashes double when embedded), and surrogate pairs are
 * never split.
 */
export function splitMessage(
  data: unknown,
  chunkSize: number,
  id: number
): unknown[] {
  const json = JSON.stringify(data);
  if (json === undefined || json.length <= chunkSize) return [data];
  const slices: string[] = [];
  let start = 0;
  let size = 0;
  for (let i = 0; i < json.length; ) {
    const { units, length } = escapedLength(json, i);
    if (size + length > chunkSize && i > start) {
      slices.push(json.slice(start, i));
      start = i;
      size = 0;
    }
    size += length;
    i += units;
  }
  slices.push(json.slice(start));
  return slices.map(
    (d, i): MessageChunk => ({
      __dandelionChunk: 1,
      id,
      i,
      n: slices.length,
      d,
    })
  );
}

/**
 * Reassembles chunks from one connection. Data channels used by the transport are reliable and
 * ordered, but chunks are stored by index anyway.
 */
export class ChunkAssembler {
  private readonly partial = new Map<
    number,
    { n: number; parts: string[]; received: number }
  >();

  /** Feed a wire message; returns the complete message, or `undefined` while chunks are missing. */
  accept(
    data: unknown
  ): { complete: true; data: unknown } | { complete: false } {
    if (!isMessageChunk(data)) return { complete: true, data };
    let p = this.partial.get(data.id);
    if (!p) {
      p = { n: data.n, parts: new Array<string>(data.n), received: 0 };
      this.partial.set(data.id, p);
    }
    if (p.parts[data.i] === undefined) {
      p.parts[data.i] = data.d;
      p.received++;
    }
    if (p.received < p.n) return { complete: false };
    this.partial.delete(data.id);
    return { complete: true, data: JSON.parse(p.parts.join('')) };
  }

  /** Number of messages still being reassembled */
  get pending(): number {
    return this.partial.size;
  }
}
