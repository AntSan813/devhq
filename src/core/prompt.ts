import { bold, dim, cyan, green, icons } from "../ui";

// Single stdin stream + reader reused across all prompts.
// Creating a new Bun.stdin.stream() per call breaks after the first read
// because the underlying fd is already consumed.
let _stdinReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
let _leftover: Uint8Array | null = null;

function getStdinReader(): ReadableStreamDefaultReader<Uint8Array> {
  if (!_stdinReader) {
    _stdinReader = Bun.stdin.stream().getReader();
  }
  return _stdinReader;
}

/** Reset stdin reader. Used in tests. */
export function resetStdinReader(): void {
  if (_stdinReader) {
    try { _stdinReader.releaseLock(); } catch {}
  }
  _stdinReader = null;
  _leftover = null;
}

/**
 * Read a single line from stdin. Returns the trimmed input.
 */
async function readLine(): Promise<string> {
  const buf: number[] = [];
  const reader = getStdinReader();

  // Process any leftover bytes from a previous read
  if (_leftover) {
    const chunk = _leftover;
    _leftover = null;
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] === 10) {
        // Found newline — save remaining bytes for next call
        if (i + 1 < chunk.length) {
          _leftover = chunk.slice(i + 1);
        }
        return Buffer.from(buf).toString("utf8").trim();
      }
      if (chunk[i] !== 13) buf.push(chunk[i]);
    }
  }

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    for (let i = 0; i < value.length; i++) {
      if (value[i] === 10) {
        // Save remaining bytes for next call
        if (i + 1 < value.length) {
          _leftover = value.slice(i + 1);
        }
        return Buffer.from(buf).toString("utf8").trim();
      }
      if (value[i] !== 13) buf.push(value[i]);
    }
  }
  return Buffer.from(buf).toString("utf8").trim();
}

/**
 * Ask a yes/no question. Returns true for yes.
 * defaultYes controls which option is highlighted and used on empty input.
 */
export async function confirm(message: string, defaultYes = true): Promise<boolean> {
  const hint = defaultYes ? `${bold("Y")}/${dim("n")}` : `${dim("y")}/${bold("N")}`;
  process.stdout.write(`${icons.arrow} ${message} [${hint}] `);

  const answer = await readLine();

  if (answer === "") return defaultYes;
  return answer.toLowerCase().startsWith("y");
}

/**
 * Ask the user to pick from a list of choices.
 * Returns the index of the chosen option.
 */
export async function select(
  message: string,
  choices: { label: string; hint?: string }[]
): Promise<number> {
  console.log(`\n${icons.arrow} ${message}\n`);

  for (let i = 0; i < choices.length; i++) {
    const c = choices[i];
    const num = bold(`${i + 1}`);
    const hint = c.hint ? ` ${dim(`— ${c.hint}`)}` : "";
    console.log(`  ${num}) ${c.label}${hint}`);
  }

  while (true) {
    process.stdout.write(`\n${dim("Choice")} [1-${choices.length}]: `);
    const answer = await readLine();
    const n = parseInt(answer, 10);
    if (n >= 1 && n <= choices.length) return n - 1;
    console.log(dim("  Invalid choice, try again."));
  }
}

/**
 * Ask for a text input with an optional default value.
 */
export async function input(message: string, defaultValue?: string): Promise<string> {
  const hint = defaultValue ? ` ${dim(`(${defaultValue})`)}` : "";
  process.stdout.write(`${icons.arrow} ${message}${hint}: `);

  const answer = await readLine();
  return answer || defaultValue || "";
}

/**
 * Ask for a port number with validation.
 */
export async function inputPort(message: string, defaultPort?: number): Promise<number> {
  while (true) {
    const hint = defaultPort ? ` ${dim(`(${defaultPort})`)}` : "";
    process.stdout.write(`${icons.arrow} ${message}${hint}: `);

    const answer = await readLine();
    if (answer === "" && defaultPort) return defaultPort;

    const port = parseInt(answer, 10);
    if (port >= 1 && port <= 65535) return port;
    console.log(dim("  Enter a valid port (1–65535)."));
  }
}
