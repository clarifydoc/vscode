import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { addDetachedWorktree, git, namedOverrides } from "./gitCall";

const plain = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

describe.skipIf(process.platform === "win32")("git calls of the extension", { timeout: 30_000 }, () => {
  let root: string;
  let garage: string;
  let program: string;
  const ran = () => (fs.existsSync(path.join(root, "ran")) ? fs.readFileSync(path.join(root, "ran"), "utf8") : "");
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cd-git-")));
    program = path.join(root, "program.sh");
    fs.writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> '${path.join(root, "ran")}'\n[ "$1" = pass ] && cat\nexit 0\n`, { mode: 0o755 });
    garage = path.join(root, "garage");
    for (const [dir, file] of [[garage, "car.ts"], [path.join(root, "other"), "van.ts"]]) {
      plain(root, "init", "-q", dir);
      fs.writeFileSync(path.join(dir, file), "export const doors = 4;\n");
      plain(dir, "add", "-A");
      plain(dir, "commit", "-qm", file);
    }
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it("a checkout runs no filter and no hook the repository names, and holds the commit's files", async () => {
    fs.writeFileSync(path.join(garage, ".git", "info", "attributes"), "* filter=wash\n");
    fs.appendFileSync(path.join(garage, ".git", "config"), `[filter "wash"]\n\tsmudge = ${program} pass\n\trequired = true\n[filter "wash=wax"]\n\tsmudge = ${program} pass\n`);
    fs.writeFileSync(path.join(garage, ".git", "extra"), `[filter "polish"]\n\tsmudge = ${program} pass\n`);
    plain(garage, "config", "includeIf.gitdir:**/.git/worktrees/**.path", path.join(garage, ".git", "extra"));
    plain(garage, "config", "core.fsmonitor", program);
    for (const h of ["post-checkout", "post-index-change", "reference-transaction"]) fs.copyFileSync(program, path.join(garage, ".git", "hooks", h));
    fs.rmSync(path.join(root, "ran"), { force: true });
    const tree = path.join(root, "tree");
    await addDetachedWorktree(garage, tree, "HEAD");
    expect(fs.readFileSync(path.join(tree, "car.ts"), "utf8")).toBe("export const doors = 4;\n");
    await git(garage, ["worktree", "remove", "--force", tree]);
    await git(garage, ["worktree", "prune"]);
    expect(fs.existsSync(tree)).toBe(false);
    expect(ran()).toBe("");
  });

  it("a checkout that fails leaves no worktree behind", async () => {
    const lost = path.join(root, "lost");
    plain(root, "clone", "-q", garage, lost);
    fs.rmSync(path.join(lost, ".git", "objects"), { recursive: true });
    fs.cpSync(path.join(garage, ".git", "objects"), path.join(lost, ".git", "objects"), { recursive: true });
    const blob = plain(lost, "rev-parse", "HEAD:car.ts");
    fs.rmSync(path.join(lost, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
    const tree = path.join(root, "lost-tree");
    await expect(addDetachedWorktree(lost, tree, "HEAD")).rejects.toThrow();
    expect(fs.existsSync(tree)).toBe(false);
    expect(plain(lost, "worktree", "list").split("\n")).toHaveLength(1);
  });

  it("reads the folder it is pointed at, whatever repository the environment names", async () => {
    const before = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(root, "other", ".git");
    try {
      expect(await git(garage, ["log", "-1", "--format=%s"])).toBe("car.ts\n");
    } finally {
      if (before === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = before;
    }
  });
});

describe("namedOverrides", () => {
  it("keeps the user's own filters and switches the repository's off, once each", () => {
    const out = ["global", "filter.lfs.smudge\ngit-lfs smudge -- %f", "local", "filter.wash.smudge\nx", "local", "filter.wash.clean\nx", "global", "hook.horn.command\nx", ""].join("\0");
    expect(namedOverrides(out, true)).toEqual([
      "-c", "filter.wash.clean=", "-c", "filter.wash.smudge=", "-c", "filter.wash.process=", "-c", "filter.wash.required=", "-c", "hook.horn.enabled=",
    ]);
    expect(namedOverrides("filter.a=b.smudge\nx\0", false)[0]).toBe("--config-env=filter.a=b.clean=CLARIFYDOC_GIT_EMPTY");
  });
});
