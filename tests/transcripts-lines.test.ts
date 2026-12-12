import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { completeLines, compressedLines, splitLines, type Line } from "../src/core/transcripts/lines";
import { cleanupTmpDirs, tmpDir } from "./helpers";

afterEach(cleanupTmpDirs);

const collect = async (lines: AsyncIterable<Line>): Promise<Line[]> => {
  const out: Line[] = [];
  for await (const line of lines) out.push(line);
  return out;
};

const bytes = (text: string) => new TextEncoder().encode(text);

async function* chunks(...parts: string[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield bytes(part);
}

describe("completeLines", () => {
  test("reading a transcript doesn't stall a subprocess pipe being read at the same time (devhq serve's hc events)", async () => {
    // In bun 1.3.9 a file read through Bun.file().stream(), as completeLines reads, stopped every pipe the process was reading from delivering more.
    const file = join(tmpDir(), "t.jsonl");
    writeFileSync(file, "x\n".repeat(50_000));
    const child = Bun.spawn(["bash", "-c", "for i in 1 2 3 4 5; do echo $i; sleep 0.1; done"], { stdout: "pipe", stderr: "ignore" });
    let heard = "";
    const reading = (async () => {
      for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) heard += chunk;
    })();
    await Bun.sleep(50);
    expect((await collect(completeLines(file, 0))).length).toBe(50_000);
    await child.exited;
    await Promise.race([reading, Bun.sleep(1_000)]);
    expect(heard.split("\n").filter(Boolean)).toEqual(["1", "2", "3", "4", "5"]);
  });

  test("yields each line with the offset just past it, and resumes from an offset", async () => {
    const file = join(tmpDir(), "t.jsonl");
    writeFileSync(file, "one\ntwo\nthree\n");
    expect(await collect(completeLines(file, 0))).toEqual([
      { text: "one", end: 4 },
      { text: "two", end: 8 },
      { text: "three", end: 14 },
    ]);
    expect(await collect(completeLines(file, 4))).toEqual([
      { text: "two", end: 8 },
      { text: "three", end: 14 },
    ]);
  });

  test("leaves a line that has no newline yet", async () => {
    const file = join(tmpDir(), "t.jsonl");
    writeFileSync(file, "done\nstill being writ");
    expect(await collect(completeLines(file, 0))).toEqual([{ text: "done", end: 5 }]);
  });

  test("reassembles a line far longer than one read, counting bytes not characters", async () => {
    const file = join(tmpDir(), "t.jsonl");
    const long = "é".repeat(600_000);
    writeFileSync(file, `${long}\nshort\n`);
    const [first, second] = await collect(completeLines(file, 0));
    expect(first?.text).toBe(long);
    expect(first?.end).toBe(1_200_001);
    expect(second).toEqual({ text: "short", end: 1_200_007 });
  });

  test("yields nothing for an empty file", async () => {
    const file = join(tmpDir(), "t.jsonl");
    writeFileSync(file, "");
    expect(await collect(completeLines(file, 0))).toEqual([]);
  });
});

describe("splitLines", () => {
  test("joins a line split across chunks, including inside a character", async () => {
    const [a, b] = [bytes("héllo\nwor"), bytes("ld\n")];
    // Cut the é in half: the decoder must see the line's bytes whole.
    const cut = async function* () {
      yield a.subarray(0, 2);
      yield a.subarray(2);
      yield b;
    };
    expect(await collect(splitLines(cut(), 10))).toEqual([
      { text: "héllo", end: 17 },
      { text: "world", end: 23 },
    ]);
  });

  test("counts from the offset it was given", async () => {
    expect(await collect(splitLines(chunks("a\n", "b\n"), 100))).toEqual([
      { text: "a", end: 102 },
      { text: "b", end: 104 },
    ]);
  });
});

describe("compressedLines", () => {
  test("reads a zstd file from its start, leaving a cut-off last line", async () => {
    const file = join(tmpDir(), "rollout.jsonl.zst");
    writeFileSync(file, Bun.zstdCompressSync(bytes("one\ntwo\npart")));
    expect((await collect(compressedLines(file))).map((l) => l.text)).toEqual(["one", "two"]);
  });

  test("a file still being compressed reads as a shorter one: the lines of its whole blocks, without failing", async () => {
    // Over a megabyte that doesn't compress away: several of zstd's 128 KiB blocks.
    const text = Array.from({ length: 12_000 }, (_, i) => `${i} ${Bun.hash(String(i)).toString(36).repeat(4)}`).join("\n") + "\n";
    const whole = Bun.zstdCompressSync(bytes(text));
    const file = join(tmpDir(), "rollout.jsonl.zst");
    writeFileSync(file, whole.subarray(0, Math.floor(whole.length * 0.7)));
    const lines = await collect(compressedLines(file));
    expect(lines.length).toBeGreaterThan(1_000);
    expect(lines.length).toBeLessThan(12_000);
    // Each one whole, in order, and ending where the text's own line does.
    const expected = text.split("\n").slice(0, lines.length);
    expect(lines.map((l) => l.text)).toEqual(expected);
    expect(lines.at(-1)!.end).toBe(expected.join("\n").length + 1);
  });

  test("a file that isn't zstd, or is gone, fails the read", async () => {
    const dir = tmpDir();
    writeFileSync(join(dir, "plain.jsonl.zst"), "one\ntwo\n".repeat(100));
    await expect(collect(compressedLines(join(dir, "plain.jsonl.zst")))).rejects.toThrow();
    await expect(collect(compressedLines(join(dir, "gone.jsonl.zst")))).rejects.toMatchObject({ code: "ENOENT" });
  });
});
