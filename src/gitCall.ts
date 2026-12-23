import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";

/**
 * Every git the extension starts. A folder opened to look at is data: nothing its `.git/config`, hooks or
 * attributes name may run, and git variables the editor was started with must not point the call at another
 * repository. The analyzer does the same in `cli/src/core/git-safe.ts`, which the extension runs as a
 * program and so cannot import: the two lists of variables are kept equal.
 * No `vscode` import, so it is testable.
 */

const SAFE_CONFIG = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "log.showSignature=false",
  "-c", "safe.bareRepository=explicit",
  "-c", "submodule.recurse=false",
];

/** The variables that tie a git process to one repository, whatever `-C` names. */
export const LOCAL_GIT_VARIABLES: readonly string[] = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_PREFIX",
  "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_CONFIG", "GIT_IMPLICIT_WORK_TREE",
  "GIT_GRAFT_FILE", "GIT_SHALLOW_FILE", "GIT_NO_REPLACE_OBJECTS", "GIT_REPLACE_REF_BASE", "GIT_DIFF_OPTS",
];

const EMPTY_VAR = "CLARIFYDOC_GIT_EMPTY";

/** No prompt, no fetch of an object a partial clone lacks, no download of an LFS file. */
function gitEnv(): NodeJS.ProcessEnv {
  const local = (name: string) => LOCAL_GIT_VARIABLES.includes(process.platform === "win32" ? name.toUpperCase() : name);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !local(name)));
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_LFS_SKIP_SMUDGE: "1", [EMPTY_VAR]: "" };
}

/** Windows looks a bare `git` up in the working directory first: name the one on PATH. */
function gitProgram(): string {
  if (process.platform !== "win32") return "git";
  for (const raw of (process.env.PATH ?? "").split(";")) {
    const dir = raw.trim().replace(/^"(.*)"$/, "$1");
    if (!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(dir)) continue;
    const candidate = path.join(dir, "git.exe");
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  return path.join(path.dirname(process.execPath), "git.exe");
}

function run(args: string[], okCode?: number): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) =>
    execFile(gitProgram(), [...SAFE_CONFIG, ...args], { maxBuffer: 4 * 1024 * 1024, env: gitEnv(), windowsHide: true }, (err, stdout, stderr) => {
      const code = err ? Number(err.code) : 0;
      if (err && !(okCode !== undefined && code === okCode)) {
        const message = (stderr || err.message).trim();
        const hint = /lazy fetching disabled|promisor remote/i.test(message) ? "\nThis is a partial clone without some of the files compared: check that commit out once with git itself, which fetches them." : "";
        reject(Object.assign(new Error(message + hint), { exitCode: code }));
      }
      else resolve({ code, stdout });
    }),
  );
}

/** `git -C cwd …args`, resolving to stdout; rejects with git's message. For commands that read no file content. */
export async function git(cwd: string, args: string[]): Promise<string> {
  return (await run(["-C", cwd, ...args])).stdout;
}

/**
 * The arguments that switch off each content filter and configured hook this repository names; the user's own
 * filters stay. `out` is `git config -z [--show-scope] --get-regexp`; without scopes all count as the repository's.
 */
export function namedOverrides(out: string, scoped: boolean): string[] {
  const fields = out.split("\0");
  const step = scoped ? 2 : 1;
  const args: string[] = [];
  const seen = new Set<string>();
  for (let i = step - 1; i < fields.length; i += step) {
    if (!fields[i]) continue;
    const key = fields[i].split("\n", 1)[0];
    const m = /^(filter|hook)\.([^]*)\.([^.]+)$/.exec(key);
    if (!m) continue;
    if (m[1] === "filter" && scoped && ["system", "global", "command"].includes(fields[i - 1])) continue;
    // A required filter without a command fails the checkout, so the whole filter goes.
    for (const setting of m[1] === "hook" ? ["enabled"] : ["clean", "smudge", "process", "required"]) {
      const off = `${m[1]}.${m[2]}.${setting}`;
      if (seen.has(off)) continue;
      seen.add(off);
      // `-c` ends the key at the first `=`; a git before 2.31 refuses the other spelling, and so runs nothing.
      if (off.includes("=")) args.push(`--config-env=${off}=${EMPTY_VAR}`);
      else args.push("-c", `${off}=`);
    }
  }
  return args;
}

async function overridesFor(cwd: string): Promise<string[]> {
  const read = (scope: string[]) => run(["-C", cwd, "config", "-z", ...scope, "--get-regexp", "^(filter|hook)[.]"], 1);
  try {
    return namedOverrides((await read(["--show-scope"])).stdout, true);
  } catch (e) {
    // 129: a git before 2.26 has no `--show-scope`. Anything else: no command runs with the names unknown.
    if ((e as { exitCode?: number }).exitCode !== 129) throw e;
    return namedOverrides((await read([])).stdout, false);
  }
}

/** Check `commit` out in a new detached worktree at `tree`, running no filter, hook or download the repository names; when that fails nothing is left behind. */
export async function addDetachedWorktree(repo: string, tree: string, commit: string): Promise<void> {
  await run([...(await overridesFor(repo)), "-C", repo, "worktree", "add", "--no-checkout", "--detach", tree, commit]);
  // Asked again there: an `includeIf` can name a config for the new worktree alone.
  try {
    await run([...(await overridesFor(tree)), "-C", tree, "reset", "--hard", "--quiet"]);
  } catch (err) {
    await git(repo, ["worktree", "remove", "--force", tree]).catch(() => undefined);
    throw err;
  }
}
