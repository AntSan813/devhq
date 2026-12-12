/**
 * Streams a transcript's lines without loading the file whole: transcripts
 * reach hundreds of megabytes, most of it logged API requests. Ported from
 * Streaming newline-delimited reader for JSONL transcripts.
 */
import { createReadStream } from "fs";
import { pipeline } from "stream";
import { createZstdDecompress } from "zlib";

export interface Line {
  readonly text: string;
  /** Byte offset just past this line's newline, counted from the start of the stream's file. */
  readonly end: number;
}

const NEWLINE = 10;

function joinBytes(parts: readonly Uint8Array[]): Uint8Array {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  parts.reduce((at, part) => {
    joined.set(part, at);
    return at + part.length;
  }, 0);
  return joined;
}

/**
 * Yields every complete line of a byte stream that starts `offset` bytes into
 * its file. A final line with no newline yet is not yielded: the writer may
 * still be appending to it, so the caller resumes from the last `end` it saw.
 * Memory is bounded by the longest line, not the file.
 */
export async function* splitLines(chunks: AsyncIterable<Uint8Array>, offset: number): AsyncGenerator<Line> {
  const decoder = new TextDecoder();
  let unfinished: Uint8Array[] = [];
  let position = offset;

  for await (const chunk of chunks) {
    let lineStart = 0;
    for (
      let newline = chunk.indexOf(NEWLINE, lineStart);
      newline !== -1;
      newline = chunk.indexOf(NEWLINE, lineStart)
    ) {
      const rest = chunk.subarray(lineStart, newline);
      const bytes = unfinished.length === 0 ? rest : joinBytes([...unfinished, rest]);
      unfinished = [];
      position += bytes.length + 1;
      yield { text: decoder.decode(bytes), end: position };
      lineStart = newline + 1;
    }
    // Copied, not viewed: the stream is free to reuse a chunk's buffer once we ask for the next one.
    if (lineStart < chunk.length) unfinished.push(chunk.slice(lineStart));
  }
}

/** Every complete line of a plain file from a byte offset onward. */
export function completeLines(path: string, offset: number): AsyncGenerator<Line> {
  return splitLines(Bun.file(path).slice(offset).stream(), offset);
}

/** Codex compresses a rollout once it is finished, as `rollout-….jsonl.zst`. */
export const isCompressed = (path: string): boolean => path.endsWith(".zst");

/**
 * Every complete line of a zstd-compressed file, from its start: a compressed
 * stream can't be entered at a byte offset. `end` counts decompressed bytes.
 * A file still being compressed reads as a shorter one, whose cut-off last
 * line is left out like any unfinished line.
 *
 * node:zlib's zstd, as in Node, ends a stream cut off mid-frame at its last
 * whole block. Not DecompressionStream("zstd"): since bun 1.4 it follows the
 * Compression Streams standard, which fails such a stream at its end.
 */
export function compressedLines(path: string): AsyncGenerator<Line> {
  // pipeline, not pipe: a read error (the file gone) ends the decompressed stream with it.
  return splitLines(pipeline(createReadStream(path), createZstdDecompress(), () => {}), 0);
}
