/**
 * skills/self-review/review-context.sh: the context the self-review and
 * review skills read. Every test builds a real workspace in a temp folder
 * (origin repos, their clones on a feature branch) and runs the script with
 * a `devhq` on the PATH. Most give it a stub devhq that prints the
 * `workspace status --json` line the test wrote; the last runs the real one
 * on a workspace it made, so the contract between the two is held too.
 *
 * The script once diffed only the working tree, so after the work was
 * committed it printed nothing and the review passed on an empty diff, which
 * looks exactly like a clean one. It now diffs each repo's branch against
 * its base, with the working tree on top, and says so whenever it can't.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "fs";
import { dirname, join, resolve } from "path";
import { makeRepoFixture, MINIMAL_YAML, setupE2E } from "./e2e-helpers";
import { cleanupTmpDirs, tmpDir } from "./helpers";

const SCRIPT = resolve(import.meta.dir, "..", "skills", "self-review", "review-context.sh");
const ENTRY = resolve(import.meta.dir, "..", "src", "index.ts");

/** What a coloured diff starts each run of colour with. */
const ANSI_ESCAPE = "\u001b[";

afterEach(() => cleanupTmpDirs());

/** git in this run's home (tests/home.ts), whose .gitconfig gives it an identity: a spawn without env gets the home bun started with. */
function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", env: process.env });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} in ${cwd} failed:\n${r.stderr}`);
  return r.stdout.trim();
}

function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** A `devhq` that prints `stdout` and exits `code`, as `devhq workspace status --json` would. */
function stubDevhq(bin: string, stdout: string, code = 0): void {
  mkdirSync(bin, { recursive: true });
  const answer = join(bin, "answer.json");
  writeFileSync(answer, stdout + "\n");
  writeFileSync(join(bin, "devhq"), `#!/bin/sh\necho "$@" >> '${join(bin, "calls")}'\ncat '${answer}'\nexit ${code}\n`);
  chmodSync(join(bin, "devhq"), 0o755);
}

/**
 * A throwaway workspace: `<root>/ws/` is the workspace folder, `<root>/origins/`
 * its repos' remotes. A folder workspace holds each repo in a folder named after
 * its project; `lone()` makes the workspace folder itself the repo instead.
 */
class Fixture {
  readonly root = tmpDir();
  readonly ws = join(this.root, "ws");
  readonly bin = join(this.root, "bin");
  /** Each project devhq knows, with its base branch. */
  readonly bases: Record<string, string> = {};
  /** The workspace's own project (the first repo added). */
  project = "";

  constructor() {
    mkdirSync(this.ws, { recursive: true });
  }

  private origin(name: string, base: string): string {
    const origin = join(this.root, "origins", name);
    mkdirSync(origin, { recursive: true });
    git(origin, "init", "--quiet", "--initial-branch", base);
    writeFile(join(origin, "README.md"), "# seed\n");
    git(origin, "add", "README.md");
    git(origin, "commit", "--quiet", "-m", "seed");
    return origin;
  }

  private known(name: string, base: string): void {
    this.bases[name] = base;
    if (!this.project) this.project = name;
  }

  /** An origin with one commit on `base`, cloned into the workspace as `<name>/` on a feature branch. */
  addRepo(name: string, base = "main"): string {
    const origin = this.origin(name, base);
    const repo = join(this.ws, name);
    git(this.root, "clone", "--quiet", origin, repo);
    git(repo, "checkout", "--quiet", "-b", "feature");
    this.known(name, base);
    return repo;
  }

  /** The worktree layout: the workspace folder is the clone itself. */
  lone(name: string, base = "main"): string {
    const origin = this.origin(name, base);
    git(this.root, "clone", "--quiet", origin, this.ws);
    git(this.ws, "checkout", "--quiet", "-b", "feature");
    this.known(name, base);
    return this.ws;
  }

  /**
   * A repo whose origin/<base> resolves but can't be diffed against: a shallow
   * clone's grafted history has no merge base, so `git diff origin/<base>...HEAD`
   * fails while `rev-parse` succeeds. `--depth` needs the file:// form.
   */
  addShallowRepo(name: string, base = "main"): string {
    const origin = this.origin(name, base);
    git(origin, "checkout", "--quiet", "-b", "feature");
    writeFile(join(origin, "src/new.ts"), "export const one = 1\n");
    git(origin, "add", "src/new.ts");
    git(origin, "commit", "--quiet", "-m", "feat: new");
    git(origin, "checkout", "--quiet", base);
    const repo = join(this.ws, name);
    git(this.root, "clone", "--quiet", "--depth", "1", "--no-single-branch", "--branch", "feature", `file://${origin}`, repo);
    this.known(name, base);
    return repo;
  }

  /**
   * A clone of only another branch (`--single-branch`): its fetch refspec
   * names that branch alone, so a bare `git fetch origin <base>` writes
   * FETCH_HEAD and leaves origin/<base> as it was, or missing.
   */
  addSingleBranchRepo(name: string, base: string, cloned: string): string {
    const origin = this.origin(name, base);
    git(origin, "branch", cloned);
    const repo = join(this.ws, name);
    git(this.root, "clone", "--quiet", "--single-branch", "--branch", cloned, origin, repo);
    git(repo, "checkout", "--quiet", "-b", "feature");
    this.known(name, base);
    return repo;
  }

  commit(repo: string, file: string, content: string, message: string): void {
    writeFile(join(repo, file), content);
    git(repo, "add", file);
    git(repo, "commit", "--quiet", "-m", message);
  }

  write(repo: string, file: string, content: string): void {
    writeFile(join(repo, file), content);
  }

  stage(repo: string, file: string, content: string): void {
    writeFile(join(repo, file), content);
    git(repo, "add", file);
  }

  /** Fast-forward the origin's base to the repo's branch: the clone's origin/<base> goes stale. */
  mergeIntoOrigin(name: string, repo: string, branch: string): void {
    const origin = join(this.root, "origins", name);
    git(origin, "fetch", "--quiet", repo, branch);
    git(origin, "merge", "--quiet", "--ff-only", "FETCH_HEAD");
  }

  /**
   * Six files renamed and edited, so only inexact rename detection pairs them,
   * and over diff.renameLimit git warns on stderr while still exiting 0.
   * Returns every path the listing should carry, sorted.
   */
  renameWarning(name: string, repo: string): string[] {
    const olds = [1, 2, 3, 4, 5, 6].map((i) => `old${i}.txt`);
    for (const [i, file] of olds.entries()) writeFile(join(repo, file), `line a ${i}\nline b\nline c\nline d\nline e\n`);
    git(repo, "add", ".");
    git(repo, "commit", "--quiet", "-m", "seed files");
    this.mergeIntoOrigin(name, repo, "feature");
    const news = olds.map((_, i) => `new${i + 1}.txt`);
    for (const [i, file] of olds.entries()) {
      git(repo, "mv", file, news[i]);
      writeFile(join(repo, news[i]), `line a ${i}\nline b CHANGED\nline c\nline d\nline e\nline f\n`);
    }
    git(repo, "add", ".");
    git(repo, "commit", "--quiet", "-m", "refactor: rename");
    git(repo, "config", "diff.renameLimit", "1");
    return [...olds, ...news].sort();
  }

  /** `devhq workspace status --json` as it would answer: every project known, this workspace under its own. */
  status(o: { bases?: Record<string, string>; workspaceDir?: string } = {}): string {
    const bases = { ...this.bases, ...o.bases };
    return JSON.stringify({
      ok: true,
      projects: Object.entries(bases).map(([project, baseBranch]) => ({
        project,
        baseBranch,
        workspaces:
          project === this.project
            ? [{ branch: "feature", dir: o.workspaceDir ?? this.ws, state: "active", ahead: 1, behind: 0, changes: 0, lastCommitAt: null, servicesUp: 0, servicesTotal: 0 }]
            : [],
      })),
    });
  }

  run(o: { cwd?: string; devhq?: { stdout: string; code?: number } | null } = {}): { stdout: string; stderr: string; code: number | null } {
    const path = [dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"];
    if (o.devhq !== null) {
      const answer = o.devhq ?? { stdout: this.status() };
      stubDevhq(this.bin, answer.stdout, answer.code);
      path.unshift(this.bin);
    }
    const r = spawnSync("bash", [SCRIPT], {
      cwd: o.cwd ?? this.ws,
      env: { ...process.env, PATH: path.join(":") },
      encoding: "utf8",
      // A regression that makes the script block fails the suite instead of hanging it.
      timeout: 60_000,
    });
    return { stdout: r.stdout, stderr: r.stderr, code: r.status };
  }
}

/** File names printed under a repo's `=== <repo>/ ===` header, sorted; notes in parentheses left out. */
function filesListed(stdout: string, repo: string): string[] {
  const header = `=== ${repo}/ ===\n`;
  const start = stdout.indexOf(header);
  if (start < 0) return [];
  const body = stdout.slice(start + header.length);
  const end = body.indexOf("\n\n");
  return (end < 0 ? body : body.slice(0, end))
    .split("\n")
    .filter((line) => line !== "" && !line.startsWith("("))
    .sort();
}

describe("review-context.sh in a folder workspace", () => {
  test("with everything committed, lists the branch's files and diff against the base devhq names", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    fx.commit(repo, "README.md", "# app\n", "docs: title");
    fx.commit(repo, "src/new.ts", "export const one = 1\n", "feat: new");

    const { stdout, stderr, code } = fx.run();

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(filesListed(stdout, "app")).toEqual(["README.md", "src/new.ts"]);
    expect(stdout).toContain("=== DIFF: app/ ===");
    expect(stdout).toContain("+# app");
    expect(stdout).toContain("+export const one = 1");
  });

  test("asks devhq once, without fetching every project (it fetches each repo's own base)", () => {
    const fx = new Fixture();
    fx.addRepo("app");
    fx.run();
    expect(readFileSync(join(fx.bin, "calls"), "utf8")).toBe("workspace status --json --no-fetch\n");
  });

  test("uncommitted changes appear beside the committed ones, each file listed once", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    fx.commit(repo, "README.md", "# app\n", "docs: title");
    fx.write(repo, "README.md", "# app\n\nmore\n");
    fx.stage(repo, "src/staged.ts", "export const staged = true\n");
    fx.write(repo, "notes.txt", "untracked\n");

    const { stdout, stderr, code } = fx.run();

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(filesListed(stdout, "app")).toEqual(["README.md", "notes.txt", "src/staged.ts"]);
    expect(stdout).toContain("+more");
    expect(stdout).toContain("+export const staged = true");
    // An untracked file is named in the list and appears in no diff (SKILL.md says so).
    expect(stdout).not.toContain("+++ b/notes.txt");
  });

  test("a repo with no changes against its base prints nothing, and stays silent beside one with changes", () => {
    const fx = new Fixture();
    fx.addRepo("app");
    const other = fx.addRepo("other");
    expect(fx.run().stdout).toBe("");

    fx.commit(other, "src/new.ts", "export const one = 1\n", "feat: new");
    const { stdout } = fx.run();
    expect(stdout).toContain("=== other/ ===");
    expect(stdout).not.toContain("app/");
  });

  test("each repo is read against its own project's base", () => {
    const fx = new Fixture();
    const app = fx.addRepo("app", "main");
    const api = fx.addRepo("api", "develop");
    fx.commit(app, "a.ts", "a\n", "feat: a");
    fx.commit(api, "b.ts", "b\n", "feat: b");

    const { stdout } = fx.run();

    expect(filesListed(stdout, "app")).toEqual(["a.ts"]);
    expect(filesListed(stdout, "api")).toEqual(["b.ts"]);
    expect(stdout).not.toContain("(");
  });

  test("prints the same context from the workspace and from deep inside one of its repos", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    fx.commit(repo, "src/deep/new.ts", "export const one = 1\n", "feat: new");

    const fromRoot = fx.run().stdout;

    expect(fromRoot).toContain("=== app/ ===");
    expect(fx.run({ cwd: repo }).stdout).toBe(fromRoot);
    expect(fx.run({ cwd: join(repo, "src", "deep") }).stdout).toBe(fromRoot);
  });

  test("finds the workspace when devhq names its folder through a symlink", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    fx.commit(repo, "src/new.ts", "export const one = 1\n", "feat: new");
    const link = join(fx.root, "ws-link");
    symlinkSync(fx.ws, link);

    const { stdout } = fx.run({ devhq: { stdout: fx.status({ workspaceDir: link }) } });

    expect(filesListed(stdout, "app")).toEqual(["src/new.ts"]);
  });

  test("fetches the base first, so a branch already merged upstream shows no diff", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    fx.commit(repo, "src/new.ts", "export const one = 1\n", "feat: new");
    fx.mergeIntoOrigin("app", repo, "feature");
    // The clone's remote-tracking ref still predates the merge.
    expect(git(repo, "rev-list", "--count", "origin/main..HEAD")).toBe("1");

    expect(fx.run().stdout).toBe("");
  });

  test("refreshes origin/<base> in a clone whose fetch refspec doesn't name the base (review D11)", () => {
    const fx = new Fixture();
    const repo = fx.addSingleBranchRepo("app", "v2", "main");
    fx.commit(repo, "src/new.ts", "export const one = 1\n", "feat: new");
    const { stdout } = fx.run();
    expect(stdout).not.toContain("(cannot diff");
    expect(filesListed(stdout, "app")).toEqual(["src/new.ts"]);
    expect(git(repo, "rev-parse", "origin/v2")).toBe(git(join(fx.root, "origins", "app"), "rev-parse", "v2"));
  });

  test("a warning git writes about the listing is never listed as a file", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    const paths = fx.renameWarning("app", repo);

    const { stdout, stderr, code } = fx.run();

    expect(code).toBe(0);
    expect(filesListed(stdout, "app")).toEqual(paths);
    expect(stderr).toBe("");
  });

  test("ignores the developer's colour setting and external diff", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    fx.commit(repo, "src/new.ts", "export const one = 1\n", "feat: new");
    fx.write(repo, "src/new.ts", "export const one = 2\n");
    git(repo, "config", "color.ui", "always");
    const external = join(fx.root, "difftool");
    const externalLog = join(fx.root, "difftool.log");
    writeFileSync(external, `#!/bin/sh\ntouch '${externalLog}'\necho EXTERNAL-DIFF-RAN\n`, { mode: 0o755 });
    git(repo, "config", "diff.external", external);

    const { stdout, code } = fx.run();

    expect(code).toBe(0);
    expect(stdout).not.toContain(ANSI_ESCAPE);
    expect(stdout).not.toContain("EXTERNAL-DIFF-RAN");
    expect(existsSync(externalLog)).toBe(false);
    expect(stdout).toContain("+++ b/src/new.ts");
    expect(filesListed(stdout, "app")).toEqual(["src/new.ts"]);
  });

  test("says so when the workspace holds no git repos at all", () => {
    const fx = new Fixture();
    fx.project = "app";
    fx.bases.app = "main";
    expect(fx.run().stdout).toContain("no git repos");
  });
});

describe("review-context.sh in a worktree-layout workspace", () => {
  test("the workspace folder is the repo, read against its project's base", () => {
    const fx = new Fixture();
    const repo = fx.lone("app", "develop");
    fx.commit(repo, "src/new.ts", "export const one = 1\n", "feat: new");
    fx.write(repo, "notes.txt", "untracked\n");

    const { stdout, stderr, code } = fx.run();

    expect(code).toBe(0);
    expect(stderr).toBe("");
    expect(filesListed(stdout, "ws")).toEqual(["notes.txt", "src/new.ts"]);
    expect(stdout).toContain("=== DIFF: ws/ ===");
    expect(stdout).not.toContain("(");
    expect(fx.run({ cwd: join(repo, "src") }).stdout).toBe(stdout);
  });
});

describe("review-context.sh says what it could not read", () => {
  test("a base refresh that fails says so, and why, and still diffs the last fetched base", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    fx.commit(repo, "src/new.ts", "export const one = 1\n", "feat: new");
    // Offline, an expired token, a VPN-only host: the last fetched base is all
    // there is. A refresh that failed must not read like one that succeeded.
    git(repo, "remote", "set-url", "origin", join(fx.root, "no-such-origin"));

    const { stdout, code } = fx.run();

    expect(code).toBe(0);
    expect(stdout).toContain("(base refresh failed: fatal:");
    expect(stdout).toContain("origin/main may be stale");
    expect(stdout).toContain("+++ b/src/new.ts");
  });

  test("a base that can't be diffed against (no merge base) says so, instead of printing nothing", () => {
    const fx = new Fixture();
    fx.addShallowRepo("app");

    const { stdout, code } = fx.run();

    expect(code).toBe(0);
    expect(stdout).toContain("=== app/ ===");
    expect(stdout).toContain("cannot diff against origin/main");
    expect(stdout).toContain("no merge base");
  });

  test("a base origin doesn't have says so, and shows the working tree", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    fx.commit(repo, "src/new.ts", "export const one = 1\n", "feat: new");
    fx.write(repo, "notes.txt", "untracked\n");

    const { stdout } = fx.run({ devhq: { stdout: fx.status({ bases: { app: "release" } }) } });

    expect(stdout).toContain("origin/release");
    expect(stdout).toContain("working tree only");
    expect(filesListed(stdout, "app")).toEqual(["notes.txt"]);
  });

  test("a folder devhq knows no project for says so, and shows its working tree", () => {
    const fx = new Fixture();
    fx.addRepo("app");
    const stray = fx.addRepo("stray");
    delete fx.bases.stray;
    fx.write(stray, "notes.txt", "untracked\n");

    const { stdout } = fx.run();

    expect(stdout).toContain("=== stray/ ===\n(base branch unknown: devhq knows no project named stray — showing the working tree only)");
    expect(filesListed(stdout, "stray")).toEqual(["notes.txt"]);
  });

  test("a folder no workspace of devhq's holds: the repo it is in, its base unknown", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    fx.commit(repo, "src/new.ts", "export const one = 1\n", "feat: new");
    fx.write(repo, "notes.txt", "untracked\n");

    const { stdout, code } = fx.run({ devhq: { stdout: fx.status({ workspaceDir: join(fx.root, "elsewhere") }) }, cwd: repo });

    expect(code).toBe(0);
    expect(stdout).toContain(`(base branch unknown: devhq knows no workspace holding ${realpathSync(repo)} — showing the working tree only)`);
    expect(filesListed(stdout, "app")).toEqual(["notes.txt"]);
  });

  test("devhq failing says so, in its own words", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    fx.write(repo, "notes.txt", "untracked\n");

    const { stdout } = fx.run({ devhq: { stdout: JSON.stringify({ ok: false, error: { code: "DB_NEEDS_MIGRATION", message: "The ledger needs migrating." } }), code: 1 } });

    expect(stdout).toContain("(base branch unknown: devhq workspace status failed: The ledger needs migrating. — showing the working tree only)");
    expect(filesListed(stdout, "app")).toEqual(["notes.txt"]);
  });

  test("no devhq on the PATH says so", () => {
    const fx = new Fixture();
    const repo = fx.addRepo("app");
    fx.write(repo, "notes.txt", "untracked\n");

    const { stdout, code } = fx.run({ devhq: null, cwd: repo });

    expect(code).toBe(0);
    expect(stdout).toContain("(base branch unknown: devhq isn't on the PATH — showing the working tree only)");
    expect(filesListed(stdout, "app")).toEqual(["notes.txt"]);
  });
});

describe("review-context.sh with the real devhq", () => {
  test("reads the base of a folder workspace devhq made, from `devhq workspace status --json`", () => {
    const e = setupE2E();
    const repo = makeRepoFixture(e.home, "myapp", { yaml: MINIMAL_YAML, withOrigin: true });
    // The .env devhq writes the allocated port into is git's to ignore, as a real repo's is.
    writeFile(join(repo, ".gitignore"), ".env\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "--quiet", "-m", "ignore .env");
    git(repo, "push", "--quiet", "origin", "main");
    expect(e.run(["workspace", "create", "feature-a", "--no-template"], { cwd: repo }).status).toBe(0);
    const ws = join(repo, "worktrees", "feature-a");
    const checkout = join(ws, "e2e-app");
    writeFile(join(checkout, "src/new.ts"), "export const one = 1\n");
    git(checkout, "add", "src/new.ts");
    git(checkout, "commit", "--quiet", "-m", "feat: new");

    const bin = join(e.home, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "devhq"), `#!/bin/sh\nexec bun run '${ENTRY}' "$@"\n`, { mode: 0o755 });
    const r = spawnSync("bash", [SCRIPT], {
      cwd: ws,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: e.home, DEVHQ_HOME: e.home },
      encoding: "utf8",
      timeout: 60_000,
    });

    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain("(");
    expect(filesListed(r.stdout, "e2e-app")).toEqual(["src/new.ts"]);
    expect(r.stdout).toContain("+export const one = 1");
  });
});
