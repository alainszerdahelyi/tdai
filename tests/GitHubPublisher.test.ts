import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitHubPublisher, parseGitHubRepo } from "../src/pr/GitHubPublisher.js";
import type { PreparedPullRequest } from "../src/types.js";

// Hermetic git: fixed identity, no user/system config, no credentials.
const gitEnv: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "TDAI Test",
  GIT_AUTHOR_EMAIL: "tdai@example.invalid",
  GIT_COMMITTER_NAME: "TDAI Test",
  GIT_COMMITTER_EMAIL: "tdai@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GITHUB_TOKEN: "",
  GH_TOKEN: "",
};
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

test("parseGitHubRepo understands https, scp-style and ssh remotes", () => {
  assert.equal(parseGitHubRepo("https://github.com/acme/shop.git"), "acme/shop");
  assert.equal(parseGitHubRepo("git@github.com:acme/shop.git"), "acme/shop");
  assert.equal(parseGitHubRepo("ssh://git@github.com/acme/shop"), "acme/shop");
  assert.equal(parseGitHubRepo("https://gitlab.com/acme/shop.git"), undefined);
});

describe("GitHubPublisher", () => {
  let tmp: string;
  let ws: string;
  let origin: string;
  let pr: PreparedPullRequest;

  beforeEach(async () => {
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "tdai-pub-")));
    ws = path.join(tmp, "ws");
    origin = path.join(tmp, "origin.git");
    await fs.mkdir(path.join(ws, "src"), { recursive: true });
    git(tmp, "init", "-q", "--bare", "-b", "main", origin);
    git(ws, "init", "-q", "-b", "main");
    await fs.writeFile(path.join(ws, "src/a.ts"), "slow\n");
    await fs.writeFile(path.join(ws, "notes.txt"), "unrelated\n");
    git(ws, "add", ".");
    git(ws, "commit", "-q", "-m", "init");

    // What the pipeline leaves behind: the applied fix, a new test, an unrelated local edit.
    await fs.writeFile(path.join(ws, "src/a.ts"), "fast\n");
    await fs.mkdir(path.join(ws, "tests"));
    await fs.writeFile(path.join(ws, "tests/a.tdai.test.ts"), "test\n");
    await fs.writeFile(path.join(ws, "notes.txt"), "work in progress\n");
    const dir = path.join(ws, ".tdai/pull-requests/abc");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "PR.md"), "body");
    pr = { branch: "tdai/slow-query-a-ts-abc", title: "fix(api): Batch it", body: "body", diff: "", directory: dir, files: ["src/a.ts", "tests/a.tdai.test.ts"] };
  });
  afterEach(() => fs.rm(tmp, { recursive: true, force: true }));

  test("without credentials: commits to a local branch, pushes nothing, prints the exact push command", async () => {
    git(ws, "remote", "add", "origin", origin);
    const result = await new GitHubPublisher({ workspaceRoot: ws, env: gitEnv, ghAvailable: false }).publish(pr);

    assert.equal(result.published, false);
    assert.equal(result.pushed, false);
    assert.match(result.message, /No GitHub credentials found/);
    assert.ok(result.commands.includes("git push -u origin tdai/slow-query-a-ts-abc"));
    assert.match(result.commands[1] ?? "", /^gh pr create --head tdai\/slow-query-a-ts-abc --title 'fix\(api\): Batch it' --body-file \.tdai\/pull-requests\/abc\/PR\.md$/);

    // The branch holds exactly the PR's files on top of HEAD…
    assert.equal(git(ws, "show", `${pr.branch}:src/a.ts`), "fast");
    assert.equal(git(ws, "show", `${pr.branch}:tests/a.tdai.test.ts`), "test");
    assert.equal(git(ws, "show", `${pr.branch}:notes.txt`), "unrelated");
    assert.equal(git(ws, "log", "-1", "--format=%s", pr.branch), "fix(api): Batch it");
    // …while the user's checkout, index and remote are untouched.
    assert.equal(git(ws, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.equal(git(ws, "diff", "--cached", "--name-only"), "");
    assert.equal(await fs.readFile(path.join(ws, "notes.txt"), "utf8"), "work in progress\n");
    assert.equal(git(origin, "branch", "--list"), "");
  });

  test("with a token: pushes the branch and opens the PR through the GitHub API", async () => {
    git(ws, "remote", "add", "origin", origin);
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ html_url: "https://github.com/acme/shop/pull/7" }), { status: 201 });
    }) as unknown as typeof fetch;

    const result = await new GitHubPublisher({
      workspaceRoot: ws,
      env: { ...gitEnv, GITHUB_TOKEN: "ghp-test-token" },
      ghAvailable: false,
      fetch: fakeFetch,
      repo: "acme/shop",
    }).publish(pr);

    assert.equal(result.published, true, result.message);
    assert.equal(result.url, "https://github.com/acme/shop/pull/7");
    assert.equal(git(origin, "show", `${pr.branch}:src/a.ts`), "fast", "branch arrived at origin");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.github.com/repos/acme/shop/pulls");
    assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { title: pr.title, head: pr.branch, base: "main", body: "body" });
    assert.equal((calls[0]!.init.headers as Record<string, string>).authorization, "Bearer ghp-test-token");
    assert.doesNotMatch(result.message, /ghp-test-token/);
  });

  test("without a remote: keeps the local branch and says how to add one", async () => {
    const result = await new GitHubPublisher({ workspaceRoot: ws, env: gitEnv, ghAvailable: false }).publish(pr);
    assert.equal(result.pushed, false);
    assert.match(result.message, /no remote "origin"/);
    assert.equal(result.commands[0], "git remote add origin <url>");
    assert.equal(git(ws, "show", `${pr.branch}:src/a.ts`), "fast");
  });

  test("refuses to overwrite an existing branch", async () => {
    git(ws, "branch", pr.branch);
    const result = await new GitHubPublisher({ workspaceRoot: ws, env: gitEnv, ghAvailable: false }).publish(pr);
    assert.equal(result.pushed, false);
    assert.match(result.message, /already exists/);
  });
});
