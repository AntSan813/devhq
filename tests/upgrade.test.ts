import { Database } from "bun:sqlite";
import { describe, expect, test, afterEach } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { spawnSync } from "child_process";
import { tmpDir, cleanupTmpDirs } from "./helpers";
import { applyMigrations } from "./db-test-helpers";
import { upgradeAt, findDevhqRoot } from "../src/commands/upgrade";

afterEach(() => {
  cleanupTmpDirs();
});

/**
 * Build a minimal "devhq install" — bare remote + local clone with package.json
 * + bin/devhq so findDevhqRoot recognises it.
 */
function makeFakeInstall(): { root: string; remote: string; author: string } {
  const remote = tmpDir();
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", remote]);

  const root = tmpDir();
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  writeFileSync(join(root, "package.json"), '{"name":"devhq"}');
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "devhq"), "#!/usr/bin/env bash\necho devhq\n");
  spawnSync("git", ["add", "."], { cwd: root });
  spawnSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init"],
    { cwd: root },
  );
  spawnSync("git", ["remote", "add", "origin", remote], { cwd: root });
  spawnSync("git", ["push", "-q", "-u", "origin", "main"], { cwd: root });

  // Second clone used to publish "upstream" commits.
  const author = tmpDir();
  spawnSync("git", ["clone", "-q", remote, author]);
  return { root, remote, author };
}

function pushNewCommit(authorDir: string, file: string, contents: string) {
  writeFileSync(join(authorDir, file), contents);
  spawnSync("git", ["add", "."], { cwd: authorDir });
  spawnSync(
    "git",
    ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", `add ${file}`],
    { cwd: authorDir },
  );
  spawnSync("git", ["push", "-q"], { cwd: authorDir });
}

describe("findDevhqRoot", () => {
  test("walks up from a nested startDir to a dir with package.json + bin/devhq", () => {
    const root = tmpDir();
    writeFileSync(join(root, "package.json"), "{}");
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "devhq"), "");
    mkdirSync(join(root, "src", "commands"), { recursive: true });
    expect(findDevhqRoot(join(root, "src", "commands"))).toBe(root);
  });

  test("throws when no candidate exists above startDir", () => {
    const root = tmpDir();
    expect(() => findDevhqRoot(root)).toThrow(/Could not locate the devhq source/);
  });
});

describe("upgradeAt", () => {
  test("noop when already up to date", async () => {
    const { root } = makeFakeInstall();
    const r = await upgradeAt(root, { skipDeps: true, silent: true });
    expect(r.noop).toBe(true);
    expect(r.before).toBe(r.after);
  });

  test("ff-merges new upstream commits", async () => {
    const { root, author } = makeFakeInstall();
    pushNewCommit(author, "v2.txt", "v2\n");

    const r = await upgradeAt(root, { skipDeps: true, silent: true });
    expect(r.noop).toBe(false);
    expect(r.before).not.toBe(r.after);
  });

  test("refuses to upgrade when working tree is dirty (no --force)", async () => {
    const { root } = makeFakeInstall();
    writeFileSync(join(root, "dirty.txt"), "x");
    expect(upgradeAt(root, { skipDeps: true, silent: true })).rejects.toThrow(/Uncommitted changes/);
  });

  test("--force pulls even when working tree is dirty", async () => {
    const { root, author } = makeFakeInstall();
    pushNewCommit(author, "v2.txt", "v2\n");
    // Add an untracked file that doesn't conflict with the upstream commit.
    writeFileSync(join(root, "local-only.txt"), "x");

    const r = await upgradeAt(root, { skipDeps: true, silent: true, force: true });
    expect(r.noop).toBe(false);
  });

  test("ff-only refuses when local has diverged", async () => {
    const { root, author } = makeFakeInstall();
    // Commit on local that's not on origin.
    writeFileSync(join(root, "local.txt"), "local\n");
    spawnSync("git", ["add", "."], { cwd: root });
    spawnSync(
      "git",
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "local"],
      { cwd: root },
    );
    // And a different commit on origin via the second clone.
    pushNewCommit(author, "remote.txt", "remote\n");

    expect(upgradeAt(root, { skipDeps: true, silent: true })).rejects.toThrow(/git pull failed/);
  });

  test("restarts systemd's loaded devhq.service only when owned and DB has no pending migrations", async () => {
    const { root, author } = makeFakeInstall();
    const binPath = join(root, "bin", "devhq");
    const realUnitHome = tmpDir();
    const unitDir = join(realUnitHome, ".config", "systemd", "user");
    const unitFile = join(unitDir, "devhq.service");
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(
      unitFile,
      `[Service]\nExecStart="${binPath}" serve\nEnvironment="DEVHQ_HOME=${realUnitHome}"\n`,
    );

    const showProps = "FragmentPath,DropInPaths,ExecStart,ActiveState,Environment,EnvironmentFiles";
    const showMatching = [
      `FragmentPath=${unitFile}`,
      "DropInPaths=",
      `ExecStart={ path=${binPath} ; argv[]=${binPath} serve ; ignore_errors=no ; }`,
      "ActiveState=active",
      `Environment=PATH=/usr/bin DEVHQ_HOME=${realUnitHome}`,
      "EnvironmentFiles=",
    ].join("\n");

    // 1. Owned active unit + no drop-ins + no pending migrations -> refreshes, daemon-reloads, re-checks show, and restarts.
    pushNewCommit(author, "v3.txt", "v3\n");
    const calls: string[][] = [];
    const r = await upgradeAt(root, {
      skipDeps: true,
      silent: true,
      runSystemctl: (args) => {
        calls.push(args);
        if (args[0] === "show") return { ok: true, stdout: showMatching, stderr: "" };
        return { ok: true, stdout: "", stderr: "" };
      },
    });
    expect(r.serviceRestarted).toBe(true);
    expect(calls).toEqual([
      ["show", "-p", showProps, "devhq.service"],
      ["daemon-reload"],
      ["show", "-p", showProps, "devhq.service"],
      ["restart", "devhq.service"],
    ]);

    // 2. Scratch DEVHQ_HOME has a matching unit file, BUT systemd's loaded unit points at a different checkout -> never restarts!
    const scratchHome = tmpDir();
    const prevHome = process.env.DEVHQ_HOME;
    process.env.DEVHQ_HOME = scratchHome;
    try {
      const scratchDir = join(scratchHome, ".config", "systemd", "user");
      mkdirSync(scratchDir, { recursive: true });
      writeFileSync(join(scratchDir, "devhq.service"), `[Service]\nExecStart="${binPath}" serve\n`);

      const otherUnitFile = join(tmpDir(), "devhq.service");
      const otherBin = `${binPath}-other`;
      writeFileSync(otherUnitFile, `[Service]\nExecStart="${otherBin}" serve\n`);
      const showOther = [
        `FragmentPath=${otherUnitFile}`,
        "DropInPaths=",
        `ExecStart={ path=${otherBin} ; argv[]=${otherBin} serve ; ignore_errors=no ; }`,
        "ActiveState=active",
        "Environment=",
        "EnvironmentFiles=",
      ].join("\n");

      pushNewCommit(author, "v4.txt", "v4\n");
      const otherCalls: string[][] = [];
      const r2 = await upgradeAt(root, {
        skipDeps: true,
        silent: true,
        runSystemctl: (args) => {
          otherCalls.push(args);
          if (args[0] === "show") return { ok: true, stdout: showOther, stderr: "" };
          return { ok: true, stdout: "", stderr: "" };
        },
      });
      expect(r2.serviceRestarted).toBe(false);
      expect(otherCalls).toEqual([["show", "-p", showProps, "devhq.service"]]);

      // 2b. A drop-in override on disk (<unit>.d/override.conf) blocks auto-restart even before daemon-reload!
      mkdirSync(`${unitFile}.d`, { recursive: true });
      writeFileSync(join(`${unitFile}.d`, "override.conf"), `[Service]\nExecStart=/other/bin/devhq serve\n`);
      pushNewCommit(author, "v4b.txt", "v4b\n");
      const dropInCalls: string[][] = [];
      const rDrop = await upgradeAt(root, {
        skipDeps: true,
        silent: true,
        runSystemctl: (args) => {
          dropInCalls.push(args);
          if (args[0] === "show") return { ok: true, stdout: showMatching, stderr: "" };
          return { ok: true, stdout: "", stderr: "" };
        },
      });
      expect(rDrop.serviceRestarted).toBe(false);
      expect(dropInCalls).toEqual([["show", "-p", showProps, "devhq.service"]]);
      rmSync(`${unitFile}.d`, { recursive: true, force: true });
    } finally {
      if (prevHome === undefined) delete process.env.DEVHQ_HOME;
      else process.env.DEVHQ_HOME = prevHome;
    }

    // 3. Owned active unit whose DB has pending migrations after the pull -> refuses to restart (#28) and leaves DB untouched!
    mkdirSync(join(realUnitHome, ".devhq"), { recursive: true });
    const dbFile = join(realUnitHome, ".devhq", "devhq.db");
    applyMigrations(dbFile, 12);
    const db = new Database(dbFile);
    db.exec("PRAGMA journal_mode = WAL");
    db.close();
    const beforeUnitText = readFileSync(unitFile, "utf8");

    mkdirSync(join(author, "src", "db", "migrations"), { recursive: true });
    pushNewCommit(author, "src/db/migrations/0099_future.sql", "CREATE TABLE future_x (id INTEGER);\n");
    const migCalls: string[][] = [];
    const r3 = await upgradeAt(root, {
      skipDeps: true,
      silent: true,
      runSystemctl: (args) => {
        migCalls.push(args);
        if (args[0] === "show") return { ok: true, stdout: showMatching, stderr: "" };
        return { ok: true, stdout: "", stderr: "" };
      },
    });
    expect(r3.serviceRestarted).toBe(false);
    expect(r3.pendingMigrations).toEqual(["0099_future.sql"]);
    expect(migCalls).toEqual([["show", "-p", showProps, "devhq.service"]]);
    expect(readFileSync(unitFile, "utf8")).toBe(beforeUnitText);
  });

  test("retrying after a failed bun install or extension build runs repair steps instead of short-circuiting noop", async () => {
    const { root, author } = makeFakeInstall();
    pushNewCommit(author, "v-repair.txt", "repair\n");

    let depsCalls = 0;
    let extCalls = 0;
    let shouldFailDeps = true;
    let shouldFailExt = true;

    // 1. Pull advances HEAD, bun install fails -> throws BUN_INSTALL and leaves pending marker in .git/.
    await expect(
      upgradeAt(root, {
        silent: true,
        skipService: true,
        runDeps: () => {
          depsCalls++;
          return shouldFailDeps ? { ok: false, stderr: "network down" } : { ok: true, stderr: "" };
        },
        runExtBuild: () => {
          extCalls++;
          return shouldFailExt ? { ok: false, stderr: "bundler error" } : { ok: true, stderr: "" };
        },
      }),
    ).rejects.toThrow(/bun install failed/);
    expect(depsCalls).toBe(1);
    expect(extCalls).toBe(0);
    // Marker inside .git/ must NOT dirty git status!
    expect(spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).stdout.trim()).toBe("");

    // 2. Retry when HEAD is already at the new commit: bun install succeeds, ext:build fails -> throws EXT_BUILD.
    shouldFailDeps = false;
    await expect(
      upgradeAt(root, {
        silent: true,
        skipService: true,
        runDeps: () => {
          depsCalls++;
          return { ok: true, stderr: "" };
        },
        runExtBuild: () => {
          extCalls++;
          return shouldFailExt ? { ok: false, stderr: "bundler error" } : { ok: true, stderr: "" };
        },
      }),
    ).rejects.toThrow(/Chrome extension build failed/);
    expect(depsCalls).toBe(2);
    expect(extCalls).toBe(1);

    // 3. Retry again once ext:build is fixed -> finishes repair cleanly and clears pending marker!
    shouldFailExt = false;
    const repaired = await upgradeAt(root, {
      silent: true,
      skipService: true,
      runDeps: () => {
        depsCalls++;
        return { ok: true, stderr: "" };
      },
      runExtBuild: () => {
        extCalls++;
        return { ok: true, stderr: "" };
      },
    });
    expect(repaired.noop).toBe(false);
    expect(repaired.repaired).toBe(true);
    expect(depsCalls).toBe(3);
    expect(extCalls).toBe(2);

    // 4. Subsequent run with nothing pending returns noop: true without re-running deps/ext.
    const next = await upgradeAt(root, {
      silent: true,
      skipService: true,
      runDeps: () => {
        depsCalls++;
        return { ok: true, stderr: "" };
      },
      runExtBuild: () => {
        extCalls++;
        return { ok: true, stderr: "" };
      },
    });
    expect(next.noop).toBe(true);
    expect(depsCalls).toBe(3);
    expect(extCalls).toBe(2);
  });
});
