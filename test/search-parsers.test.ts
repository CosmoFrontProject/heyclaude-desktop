// Adapted from clouddev-base test/search.test.ts (MIT; see LICENSE.clouddev-base).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createGlobMatchers } from "../src/client/search/glob-match.js";
import { createGitIgnore } from "../src/client/search/gitignore.js";
import { createGitIndex } from "../src/client/search/git-index.js";

const { compileGlob, compileWildmatch } = createGlobMatchers();
const { parseIgnoreFile, isIgnored, configValue } = createGitIgnore(compileWildmatch);
const { readIndexPaths } = createGitIndex();

test("compileGlob follows gitignore-style matching", () => {
  const cases: Array<[string, string, boolean]> = [
    ["*.ts", "a.ts", true],
    ["*.ts", "src/deep/a.ts", true],
    ["*.ts", "a.tsx", false],
    ["src/*.ts", "src/a.ts", true],
    ["src/*.ts", "src/deep/a.ts", false],
    ["**/*.test.ts", "a.test.ts", true],
    ["**/*.test.ts", "x/y/a.test.ts", true],
    ["src/**/*.{js,jsx}", "src/a/b.jsx", true],
    ["src/**/*.{js,jsx}", "src/b.js", true],
    ["src/**/*.{js,jsx}", "lib/b.js", false],
    ["file?.md", "file1.md", true],
    ["[!a]*.md", "b.md", true],
    ["[!a]*.md", "a.md", false],
    ["./docs/*.md", "docs/x.md", true],
    ["a+b(1).txt", "a+b(1).txt", true],
    ["{src,lib}/**", "lib/x/y.ts", true],
    ["{src,lib}/**", "test/x.ts", false],
    ["src/**.ts", "src/a/b.ts", true],
    ["[a-c]?.txt", "b1.txt", true],
    ["[a-c]?.txt", "d1.txt", false],
    ["*", "a/b", true],
    ["a*/b", "a/x/b", false],
  ];

  for (const [pattern, path, expected] of cases) {
    assert.equal(compileGlob(pattern)(path), expected, `${pattern} vs ${path}`);
  }
});

test("glob and .gitignore patterns cannot backtrack catastrophically", () => {
  const name = "a".repeat(200);
  const startedAt = performance.now();

  for (let i = 0; i < 200; i++) {
    assert.equal(compileGlob("*a*a*a*a*a*a*a*a*a*a*b")(name), false);
    assert.equal(compileGlob("**a**a**a**a**a**a**a**b")(`${name}/${name}`), false);
    assert.equal(compileWildmatch("*a*a*a*a*a*a*a*a*a*a*b")(name), false);
    assert.equal(compileWildmatch("**/a*a*a*a*a*a*a*b/**")(`${name}/${name}/x`), false);
  }

  assert.ok(performance.now() - startedAt < 2000, "matching should take linear time");
});

test("gitignore patterns follow Git's rules", () => {
  const rules = parseIgnoreFile([
    "# a comment",
    "*.log",
    "!keep.log",
    "/root-only",
    "build/",
    "doc/*.md",
    "**/temp",
    "logs/**",
    "a/**/b",
    "\\#hash",
    "\\!bang",
    "trailing   ",
    "space\\ ",
    "*.py[cod]",
    "[[:digit:]]*.tmp",
    "",
  ].join("\n"), "", false);

  const cases: Array<[string, boolean, boolean]> = [
    ["a.log", false, true],
    ["x/y/b.log", false, true],
    ["keep.log", false, false],
    ["x/keep.log", false, false],
    ["a.log.txt", false, false],
    ["root-only", false, true],
    ["src/root-only", false, false],
    ["build", true, true],
    ["src/build", true, true],
    ["build", false, false], // a file named build: "build/" is for folders only
    ["doc/a.md", false, true],
    ["doc/sub/a.md", false, false],
    ["x/doc/a.md", false, false],
    ["temp", true, true],
    ["a/b/temp", false, true],
    ["logs", true, false],
    ["logs/x/y", false, true],
    ["a/b", false, true],
    ["a/x/y/b", false, true],
    ["#hash", false, true],
    ["!bang", false, true],
    ["trailing", false, true],
    ["space ", false, true],
    ["space", false, false],
    ["x.pyc", false, true],
    ["x.py", false, false],
    ["7.tmp", false, true],
    ["x.tmp", false, false],
  ];

  for (const [path, isDir, expected] of cases) {
    assert.equal(isIgnored([rules], path, path.slice(path.lastIndexOf("/") + 1), isDir), expected, path);
  }

  // A deeper file wins over a shallower one, and is anchored to its own folder.
  const sub = parseIgnoreFile("!keep.txt\n/only-here\n", "sub", false);
  const top = parseIgnoreFile("*.txt\n", "", false);
  assert.equal(isIgnored([top, sub], "sub/keep.txt", "keep.txt", false), false);
  assert.equal(isIgnored([top, sub], "sub/other.txt", "other.txt", false), true);
  assert.equal(isIgnored([top], "keep.txt", "keep.txt", false), true);
  assert.equal(isIgnored([top, sub], "sub/only-here", "only-here", false), true);
  assert.equal(isIgnored([top, sub], "sub/x/only-here", "only-here", false), false);

  // Case-insensitive file systems compare lower-cased text.
  assert.equal(isIgnored([parseIgnoreFile("*.LOG\n", "", true)], "a.log", "a.log", false), true);
  assert.equal(isIgnored([parseIgnoreFile("*.LOG\n", "", false)], "a.log", "a.log", false), false);
});

test("configValue reads core.excludesFile from Git config text", () => {
  const config = [
    "[user]",
    "  excludesfile = /not/this",
    "[core]",
    "\tautocrlf = input",
    "\texcludesFile = \"~/my ignore\" # comment",
    "[core \"sub\"]",
    "  excludesfile = /nor/this",
  ].join("\n");

  assert.equal(configValue(config, "core", "excludesfile"), "~/my ignore");
  assert.equal(configValue("[core]\nexcludesfile = /a/b ; note\n", "core", "excludesfile"), "/a/b");
  assert.equal(configValue("[core]\nautocrlf = true\n", "core", "excludesfile"), undefined);
});

/** Synthetic Git index fixture, without spawning git or relying on developer config. */
function gitIndex(entries: Array<{ path: string; mode: number }>, version = 2, hashBytes = 20, extended = false): Buffer {
  const header = Buffer.alloc(12);
  header.write("DIRC", 0, "latin1");
  header.writeUInt32BE(version, 4);
  header.writeUInt32BE(entries.length, 8);
  let previous: Buffer = Buffer.alloc(0);
  const records = entries.map(({ path, mode }) => {
    const name = Buffer.from(path);
    const flagsAt = 40 + hashBytes;
    const fixedLength = flagsAt + 2 + (extended ? 2 : 0);
    const fixed = Buffer.alloc(fixedLength);
    fixed.writeUInt32BE(mode, 24);
    fixed.writeUInt16BE(Math.min(name.length, 0xfff) | (extended ? 0x4000 : 0), flagsAt);
    if (version === 4) {
      let common = 0;
      while (common < previous.length && common < name.length && previous[common] === name[common]) common++;
      let strip = previous.length - common;
      const encoded = [strip & 0x7f];
      while ((strip = Math.floor(strip / 128)) > 0) { strip--; encoded.unshift((strip & 0x7f) | 0x80); }
      previous = name;
      return Buffer.concat([fixed, Buffer.from(encoded), name.subarray(common), Buffer.from([0])]);
    }
    const record = Buffer.alloc((fixedLength + name.length + 8) & ~7);
    fixed.copy(record);
    name.copy(record, fixedLength);
    return record;
  });
  return Buffer.concat([header, ...records, Buffer.alloc(hashBytes)]);
}

test("the Git index is read without git, and only for regular files", () => {
  const index = gitIndex([
    { path: "a.txt", mode: 0o100644 },
    { path: "bin/run", mode: 0o100755 },
    { path: "link", mode: 0o120000 },
    { path: "sub", mode: 0o160000 },
    { path: `deep/${"x".repeat(5000)}.txt`, mode: 0o100644 },
  ]);

  assert.deepEqual(readIndexPaths(index), ["a.txt", "bin/run", `deep/${"x".repeat(5000)}.txt`]);
  assert.equal(readIndexPaths(Buffer.from("not an index at all")), undefined);
  assert.equal(readIndexPaths(index.subarray(0, 100)), undefined);
});

for (const version of [2, 3, 4]) {
  for (const hashBytes of [20, 32]) {
    test(`Git index v${version} with ${hashBytes === 20 ? "SHA-1" : "SHA-256"} preserves tracked regular paths`, () => {
      const paths = ["src/a.ts", "src/ab.ts", "src/b/c.ts", "src/b/d.ts", "src/中文.ts", "zz.txt"];
      const entries = paths.map((path) => ({ path, mode: 0o100644 }));
      assert.deepEqual(readIndexPaths(gitIndex(entries, version, hashBytes)), paths);
      if (version >= 3) assert.deepEqual(readIndexPaths(gitIndex(entries, version, hashBytes, true)), paths);
    });
  }
}

test("index v4 decodes shared UTF-8 prefixes and multi-byte strip varints", () => {
  const paths = ["src/中文甲.ts", "src/中文乙.ts", `src/${"x".repeat(200)}.txt`, "zz.txt"];
  assert.deepEqual(readIndexPaths(gitIndex(paths.map((path) => ({ path, mode: 0o100644 })), 4)), paths);
});

test("malformed indexes are rejected without accepting partial tracked lists", () => {
  const good = gitIndex([{ path: "src/a.ts", mode: 0o100644 }]);
  const badVersion = Buffer.from(good);
  badVersion.writeUInt32BE(99, 4);
  assert.equal(readIndexPaths(badVersion), undefined);
  const impossibleCount = Buffer.from(good);
  impossibleCount.writeUInt32BE(0xffffffff, 8);
  assert.equal(readIndexPaths(impossibleCount), undefined);
  const wrongLength = Buffer.from(good);
  wrongLength.writeUInt16BE(100, 12 + 60);
  assert.equal(readIndexPaths(wrongLength), undefined);
  assert.equal(readIndexPaths(gitIndex([{ path: "a", mode: 0o100644 }], 2, 20, true)), undefined);
  const impossibleStrip = gitIndex([{ path: "src/a.ts", mode: 0o100644 }], 4);
  impossibleStrip[12 + 62] = 1; // No previous path exists to strip.
  assert.equal(readIndexPaths(impossibleStrip), undefined);
});

for (const signature of ["link", "sdir"]) {
  test(`mandatory Git index ${signature} extension is rejected rather than returning a partial list`, () => {
    for (const hashBytes of [20, 32]) {
      for (const names of [[], ["tracked.log"]]) {
        const index = gitIndex(names.map((path) => ({ path, mode: 0o100644 })), 2, hashBytes);
        const extension = Buffer.alloc(8);
        extension.write(signature);
        const withExtension = Buffer.concat([index.subarray(0, -hashBytes), extension, index.subarray(-hashBytes)]);
        assert.equal(readIndexPaths(withExtension), undefined);
        // Optional uppercase extensions do not change the tracked entry list.
        extension.write("TREE");
        assert.deepEqual(readIndexPaths(Buffer.concat([index.subarray(0, -hashBytes), extension, index.subarray(-hashBytes)])), names);
      }
    }
  });
}

test("glob matches dot directories and treats regular-expression metacharacters literally", () => {
  assert.ok(compileGlob("**/*.yml")(".github/workflows/ci.yml"));
  assert.ok(compileGlob(".github/workflows/*.yml")(".github/workflows/ci.yml"));
  assert.ok(compileGlob("a+b(1).txt")("docs/a+b(1).txt"));
  assert.equal(compileGlob("a+b(1).txt")("ab1.txt"), false);
});

test("Git wildmatch rejects malformed patterns and supports POSIX classes", () => {
  for (const pattern of ["[unterminated", "[[:unknown:]]", "abc\\"]) {
    assert.equal(compileWildmatch(pattern)(pattern), false);
  }
  assert.ok(compileWildmatch("[[:upper:]][[:digit:]]")("A7"));
  assert.equal(compileWildmatch("[[:upper:]][[:digit:]]")("a7"), false);
  assert.ok(compileWildmatch("[[:upper:]][[:digit:]]", true)("a7"));
  assert.equal(compileWildmatch("a**b")("a/x/b"), false);
  assert.ok(compileWildmatch("a/**/b")("a/b"));
  assert.ok(compileWildmatch("a/**/b")("a/x/y/b"));
});
