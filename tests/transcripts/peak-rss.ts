/**
 * `bun peak-rss.ts <transcript>`: reads a Claude transcript with the reader
 * and prints this process's peak memory and the offset it read to, as JSON.
 * Run in its own process so the peak is the read's alone.
 */
import { claudeReader } from "../../src/core/transcripts/readers/claude";
import { DEVHQ_RULES } from "../../src/core/transcripts/reader";

const reading = await claudeReader.read(process.argv[2]!, null, DEVHQ_RULES);
console.log(
  JSON.stringify({
    peakMiB: process.resourceUsage().maxRSS >> 10,
    offset: reading.offset,
    lastHumanAt: reading.chat?.lastHumanAt ?? null,
  }),
);
