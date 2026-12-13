import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import JSZip from "jszip";
import { localSources, VERSION } from "../src/appConfig.js";

// Check the downloadable artifacts on every platform, including Linux CI.
const archive = path.resolve("dist/downloads/ai-chat-exporter-local.zip");
const zip = await JSZip.loadAsync(await readFile(archive), { checkCRC32: true });
const prefix = "ai-chat-exporter-local/";
const downloads = ["ai-chat-exporter-extension.zip", "Save Google AI Chat.shortcut"];
for (const name of downloads) {
  const included = await zip.file(prefix + "dist/downloads/" + name).async("nodebuffer");
  assert.ok(included.equals(await readFile(path.join("dist/downloads", name))), name + " differs from the site");
}
for (const name of ["src/appConfig.js", "server/start.js", "server/localSessions.js", "dist/index.html", "dist/build-info.json"]) {
  assert.ok((await zip.file(prefix + name).async("nodebuffer")).equals(await readFile(name)), "Stale file: " + name);
}
const extension = await JSZip.loadAsync(await readFile("dist/downloads/ai-chat-exporter-extension.zip"), { checkCRC32: true });
const manifest = JSON.parse(await extension.file("ai-chat-exporter-extension/manifest.json").async("string"));
assert.equal(manifest.version, VERSION);
assert.equal(JSON.parse(await readFile("dist/build-info.json", "utf8")).version, VERSION);
console.log("Website, local server, Chrome extension and Shortcut package checks passed.");
// Test the actual shipped Mac archive, outside the repo and without node_modules.
if (process.platform !== "darwin" || process.argv.includes("--archives-only")) process.exit(0);
const directory = await mkdtemp(path.join(tmpdir(), "ai-exporter-distribution-"));
let child;
try {
  execFileSync("ditto", ["-x", "-k", archive, directory]);
  const root = path.join(directory, "ai-chat-exporter-local");
  for (const entry of Object.values(zip.files)) {
    const info = await stat(path.join(directory, entry.name));
    assert.ok(Math.abs(Date.now() - info.mtimeMs) < 10 * 60 * 1000, `Unexpected extracted date: ${entry.name}`);
  }
  const launcher = await stat(path.join(root, "Open AI Chat Exporter.command"));
  assert.ok(launcher.mode & 0o100, "Launcher must be executable");
  child = spawn(process.execPath, ["server/start.js"], { cwd: root, env: { ...process.env, AI_EXPORTER_PORT: "4189" }, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Packaged server did not start")), 10000);
    child.stdout.on("data", bytes => { if (bytes.toString().includes("is ready")) { clearTimeout(timer); resolve(); } });
    child.once("exit", code => { clearTimeout(timer); reject(new Error(`Packaged server exited: ${code}`)); });
    child.once("error", reject);
  });
  const base = "http://127.0.0.1:4189";
  for (const entry of ["/", "/ai-chat-exporter", "http://localhost:4189/ai-chat-exporter/"]) {
    const response = await fetch(new URL(entry + "?source=claude-code", base), { redirect: "manual" });
    assert.equal(response.status, 302);
    assert.equal(response.headers.get("location"), base + "/ai-chat-exporter/?source=claude-code");
  }
  const home = await fetch(base);
  assert.equal(home.status, 200);
  assert.equal(home.url, base + "/ai-chat-exporter/?source=codex");
  const foreign = await fetch(base + "/api/local-sessions?status=1", {
    headers: { "X-AI-Exporter": "local-sessions", Origin: "https://example.invalid" }
  });
  assert.equal(foreign.status, 403);
  const html = await (await fetch(base + "/ai-chat-exporter/")).text();
  assert.ok(html.includes("AI Chat Exporter"));
  for (const asset of html.matchAll(/(?:src|href)="([^" ]+\.(?:js|css))"/g)) assert.equal((await fetch(base + asset[1])).status, 200);
  const status = await fetch(base + "/api/local-sessions?status=1", { headers: { "X-AI-Exporter": "local-sessions" } });
  assert.deepEqual(await status.json(), { app: "ai-chat-exporter", version: VERSION, sources: localSources() });
  for (const name of downloads) {
    const response = await fetch(base + "/ai-chat-exporter/downloads/" + encodeURIComponent(name));
    assert.equal(response.status, 200);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(await readFile(path.join("dist/downloads", name))), name + " differs from the site");
  }
  for (const source of localSources()) {
    const response = await fetch(base + "/api/local-sessions?source=" + source, { headers: { "X-AI-Exporter": "local-sessions" } });
    const data = await response.json();
    assert.equal(response.status, 200, source + " list failed");
    assert.ok(Array.isArray(data));
    console.log(`${source}: packaged app discovered ${data.length} sessions (metadata only).`);
  }
  assert.equal((await fetch(base + "/api/local-sessions?source=codex")).status, 403);
  console.log("Extracted timestamps, executable launcher, standalone server, assets, downloads and access checks passed.");
} finally {
  if (child && child.exitCode === null) { const exited = new Promise(resolve => child.once("exit", resolve)); child.kill(); await exited; }
  await rm(directory, { recursive: true, force: true });
}
