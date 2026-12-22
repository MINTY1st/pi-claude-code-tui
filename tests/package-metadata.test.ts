import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));

test("所有スコープの公開候補名と public な npm レジストリ設定を使う", () => {
  assert.equal(manifest.name, "@minty1st/pi-claude-code-tui");
  assert.equal(manifest.repository.url, "git+https://github.com/MINTY1st/pi-claude-code-tui.git");
  assert.notEqual(manifest.private, true);
  assert.deepEqual(manifest.publishConfig, { access: "public", registry: "https://registry.npmjs.org/" });
});

test("ロックファイルと動作条件がパッケージ定義に一致する", () => {
  assert.equal(lock.name, manifest.name);
  assert.equal(lock.packages[""].name, manifest.name);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);
  assert.equal(manifest.engines.node, ">=24.21.0");
  assert.deepEqual(lock.packages[""].engines, manifest.engines);
});

test("T001 型検査と単体テストには Opus・Sonnet 5.6 を収録した Pi 1.11.0 を使う", () => {
  for (const dependency of ["@earendil-works/pi-ai", "@earendil-works/pi-agent-core", "@earendil-works/pi-coding-agent"]) {
    assert.equal(manifest.devDependencies[dependency], "^1.11.0", dependency);
    assert.equal(lock.packages[""].devDependencies[dependency], "^1.11.0", dependency);
    assert.equal(lock.packages[`node_modules/${dependency}`].version, "1.11.0", dependency);
  }
});

test("Windows 用の node-pty は optionalDependencies に版を固定して置き、インストール時のスクリプトに頼らない", () => {
  assert.deepEqual(manifest.optionalDependencies, { "@lydell/node-pty": "1.2.0-beta.18" });
  assert.equal(manifest.dependencies, undefined);
  assert.equal(lock.packages["node_modules/@lydell/node-pty"].version, "1.2.0-beta.18");
  assert.equal(lock.packages["node_modules/@lydell/node-pty-win32-x64"].optional, true);
  assert.equal(lock.packages["node_modules/@lydell/node-pty"].hasInstallScript, undefined);
});

test("配布物に文書と派生元・magpie の MIT 表示を含める", () => {
  assert.deepEqual(manifest.files, ["src", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md"]);
  assert.equal(manifest.license, "MIT");
  const license = readFileSync(new URL("../LICENSE", import.meta.url), "utf8");
  const notices = readFileSync(new URL("../THIRD_PARTY_NOTICES.md", import.meta.url), "utf8");
  assert.match(license, /Copyright \(c\) 2026 Armin Ronacher/);
  assert.match(notices, /Copyright \(c\) 2026 yetone/);
  const permissionAndDisclaimer = license.split("\n\n").slice(2).join("\n\n").trim();
  assert.ok(permissionAndDisclaimer.length > 800);
  assert.ok(notices.includes(permissionAndDisclaimer));
});

test("Pi ギャラリー向けのキーワード・拡張定義・ホスト依存を保持する", () => {
  for (const keyword of ["pi-package", "pi", "provider", "tui", "pty"]) assert.ok(manifest.keywords.includes(keyword), keyword);
  assert.deepEqual(manifest.pi.extensions, ["./src/index.ts"]);
  for (const dependency of ["@earendil-works/pi-ai", "@earendil-works/pi-coding-agent"]) {
    assert.equal(manifest.peerDependencies[dependency], "*");
    assert.equal(manifest.dependencies?.[dependency], undefined);
  }
});

test("公開する Markdown 文書をすべて英語で記載する", () => {
  // T055
  for (const file of ["README.md", "THIRD_PARTY_NOTICES.md"]) {
    const content = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(content, /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u, file);
  }
});

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const readDocument = (name: string) => readFileSync(new URL(`../docs/${name}`, import.meta.url), "utf8");

test("T053 README の Configuration の表に statusLine の 2 つの変数の行がある", () => {
  const configuration = readme.slice(readme.indexOf("## Configuration"), readme.indexOf("## Limitations"));
  for (const name of ["PI_CLAUDE_CODE_STATUS_LINE_COMMAND", "PI_CLAUDE_CODE_STATUS_LINE_INHERIT"]) {
    assert.ok(configuration.split("\n").some((line) => line.startsWith(`| \`${name}\` |`)), name);
  }
});

test("T054 README の Status line (opt-in) の節が -p モード・rate_limits・何も出力しないスクリプトに触れる", () => {
  const start = readme.indexOf("### Status line (opt-in)");
  assert.ok(start >= 0);
  const next = readme.slice(start + 1).search(/\n##/u);
  const section = next < 0 ? readme.slice(start) : readme.slice(start, start + 1 + next);
  for (const phrase of ["claude -p", "rate_limits", "prints nothing"]) assert.ok(section.includes(phrase), phrase);
});

test("T055 docs は status-line.ts・← for agents・指紋の status line を説明する", () => {
  assert.ok(readDocument("architecture.md").includes("status-line.ts"));
  assert.ok(readDocument("turn-lifecycle.md").includes("← for agents"));
  assert.ok(readDocument("worker-reuse.md").includes("status line"));
});
