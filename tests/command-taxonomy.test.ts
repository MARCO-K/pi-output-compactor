import test from "node:test";
import assert from "node:assert/strict";
import {
  ESTIMATION_RULES,
  classifyCommand,
  classifySegment,
  commandKey,
  isBroadScan,
  splitSegments,
} from "../extensions/lib/command-taxonomy.ts";

test("classifySegment recognizes the compactable kinds", () => {
  assert.equal(classifySegment("rg -n foo src"), "grep");
  assert.equal(classifySegment("ripgrep foo"), "grep");
  assert.equal(classifySegment("egrep foo"), "grep");
  assert.equal(classifySegment("find . -name x"), "find");
  assert.equal(classifySegment("fd x"), "find");
  assert.equal(classifySegment("ls -la"), "ls");
  assert.equal(classifySegment("tree"), "tree");
  assert.equal(classifySegment("cat file"), "cat");
  assert.equal(classifySegment("git status --short"), "git-status");
  assert.equal(classifySegment("git diff HEAD"), "git-diff");
  assert.equal(classifySegment("git show abc"), "git-diff");
  assert.equal(classifySegment("git log"), "git-log");
  assert.equal(classifySegment("git add ."), "git-mutating");
  assert.equal(classifySegment("pytest"), "test");
  assert.equal(classifySegment("npm test"), "test");
  assert.equal(classifySegment("npx mocha tests"), "test");
  assert.equal(classifySegment("docker ps"), "docker-ps");
  assert.equal(classifySegment("echo hi"), "other");
});

test("classifySegment strips sudo/command/time prefixes", () => {
  assert.equal(classifySegment("sudo rg foo"), "grep");
  assert.equal(classifySegment("time git status"), "git-status");
});

test("classifySegment strips env-var assignments and sudo -u wrappers", () => {
  assert.equal(classifySegment("FOO=1 rg foo"), "grep");
  assert.equal(classifySegment("A=1 B=2 git status"), "git-status");
  assert.equal(classifySegment("sudo -u marco git status"), "git-status");
  assert.equal(classifySegment("time -p rg foo"), "grep");
});

test("classifySegment finds git subcommands after global flags", () => {
  assert.equal(classifySegment("git -C /repo status"), "git-status");
  assert.equal(classifySegment("git -c core.editor=vim log"), "git-log");
  assert.equal(classifySegment("git --git-dir=/x --work-tree=/y diff"), "git-diff");
  assert.equal(classifySegment("git --no-pager log"), "git-log");
  assert.equal(classifySegment("git remote -v"), "other");
  assert.equal(classifySegment("git -C /repo"), "other");
});

test("classifySegment leaves subshells and wrapped commands alone", () => {
  // Parsing territory (tree-sitter in TODO): these stay "other" by design.
  assert.equal(classifySegment("(rg foo | head)"), "other");
  assert.equal(classifySegment("xargs -a files.txt rg foo"), "other");
});

test("classifyCommand uses the primary segment", () => {
  assert.equal(classifyCommand("cd /tmp && git status"), "git-status");
  assert.equal(classifyCommand("export FOO=1; rg foo"), "grep");
});

test("every compactable kind carries an estimation rule — and only those", () => {
  for (const kind of ["grep", "find", "ls", "tree", "git-status", "git-diff", "git-log", "test"] as const) {
    const rule = ESTIMATION_RULES[kind];
    assert.ok(rule, `missing estimation rule for ${kind}`);
    assert.ok(rule!.ratio > 0 && rule!.ratio < 1);
  }
  // Kinds compaction never touches carry no rule: the estimate must not
  // promise savings for them.
  assert.equal(ESTIMATION_RULES["cat"], undefined);
  assert.equal(ESTIMATION_RULES["git-mutating"], undefined);
  assert.equal(ESTIMATION_RULES["docker-ps"], undefined);
});

test("isBroadScan flags recursive root scans only", () => {
  assert.ok(isBroadScan("find / -name x"));
  assert.ok(isBroadScan("ls -R /usr"));
  assert.ok(isBroadScan("find . -name '*.ts'"));
  assert.equal(isBroadScan("find . -name x"), false);
  assert.equal(isBroadScan("ls src"), false);
});

test("commandKey normalizes cd prefixes and multi-word tools", () => {
  assert.equal(commandKey("cd /tmp && rg foo", "bash"), "rg");
  assert.equal(commandKey("git status --short", "bash"), "git status");
  assert.equal(commandKey("sudo find / -name x", "bash"), "find");
  assert.equal(commandKey("", "read"), "read");
});

test("splitSegments splits on shell separators", () => {
  assert.deepEqual(splitSegments("cd /tmp && rg foo | head"), ["cd /tmp", "rg foo", "head"]);
});

test("splitSegments respects quotes", () => {
  assert.deepEqual(splitSegments('rg "foo;bar" src'), ["rg foo;bar src"]);
  assert.deepEqual(splitSegments("git commit -m 'a && b' && git status"), [
    "git commit -m a && b",
    "git status",
  ]);
  assert.equal(classifyCommand("git commit -m 'fix: x | y'"), "git-mutating");
});

test("splitSegments splits newlines outside quotes only", () => {
  assert.deepEqual(splitSegments("cd /tmp\nrg foo"), ["cd /tmp", "rg foo"]);
  assert.deepEqual(splitSegments("rg 'multi\nline' src"), ["rg multi\nline src"]);
});