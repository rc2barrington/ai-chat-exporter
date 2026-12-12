import { open, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { parseClaudeCodeJsonl } from "../src/parsers/claudeJsonl.js";
import { readLines } from "./lineFiles.js";

// Title records ("custom-title", "ai-title") can sit anywhere in a log, and
// the last of each kind wins. Searching the raw bytes for them, instead of
// splitting and decoding every line, keeps a large history quick to list:
// about 1 GB of logs took 81 s line by line and 2 s this way. Only a line
// holding a marker is decoded.
const TITLE_MARKERS = [Buffer.from('"custom-title"'), Buffer.from('"ai-title"')];
const CHUNK = 8 << 20;
export async function readTitles(filename) {
  const titles = { customTitle: "", aiTitle: "" };
  const handle = await open(filename, "r");
  const buffer = Buffer.alloc(CHUNK);
  let carry = Buffer.alloc(0), position = 0;
  const visit = (body) => {
    for (const marker of TITLE_MARKERS) {
      for (let at = body.indexOf(marker); at !== -1; at = body.indexOf(marker, at + marker.length)) {
        const start = body.lastIndexOf(10, at) + 1;
        let end = body.indexOf(10, at);
        if (end === -1) end = body.length;
        try {
          const row = JSON.parse(body.toString("utf8", start, end));
          if (row.type === "custom-title" && typeof row.customTitle === "string") titles.customTitle = row.customTitle;
          if (row.type === "ai-title" && typeof row.aiTitle === "string") titles.aiTitle = row.aiTitle;
        } catch { /* Live logs can end with an incomplete record. */ }
        at = end;
      }
    }
  };
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, CHUNK, position);
      if (!bytesRead) break;
      position += bytesRead;
      const chunk = carry.length ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      const lastLine = chunk.lastIndexOf(10);
      // Keep a partial last line for the next read; copy it, since the read
      // buffer is reused.
      carry = Buffer.from(chunk.subarray(lastLine + 1));
      if (lastLine !== -1) visit(chunk.subarray(0, lastLine + 1));
    }
    if (carry.length) visit(carry);
  } finally { await handle.close(); }
  return titles;
}

// Discover only top-level project sessions, not subagent logs or credentials.
export function createClaudeSessions(home) {
  const known = new Map();
  // Titles of logs that have not changed since the last list.
  const titleCache = new Map();
  // One scan at a time: a list asked for while one runs gets its result,
  // so the start-up scan and the page's first list never interleave.
  let scanning = null;
  function list() {
    scanning ||= scan().finally(() => { scanning = null; });
    return scanning;
  }
  async function scan() {
    known.clear();
    let root;
    try { root = await realpath(path.join(home, "projects")); }
    catch (error) { if (error.code === "ENOENT") return []; throw error; }
    const results = [];
    for (const project of await readdir(root, { withFileTypes: true })) {
      if (!project.isDirectory() || project.isSymbolicLink()) continue;
      const directory = path.join(root, project.name);
      const names = new Map();
      try {
        const index = JSON.parse(await readFile(path.join(directory, "sessions-index.json"), "utf8"));
        for (const entry of index.entries || []) {
          if (!entry.isSidechain && entry.sessionId && (entry.customTitle || entry.summary)) names.set(entry.sessionId, entry.customTitle || entry.summary);
        }
      } catch (error) { if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error; }
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isFile() || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}\.jsonl$/i.test(entry.name)) continue;
        const filename = path.join(directory, entry.name);
        const id = entry.name.slice(0, -6);
        const info = await stat(filename);
        // Title records may be appended after the index. Never expose a prompt as a title.
        const cached = titleCache.get(filename);
        const fresh = cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs;
        const { customTitle, aiTitle } = fresh ? cached : await readTitles(filename);
        if (!fresh) titleCache.set(filename, { size: info.size, mtimeMs: info.mtimeMs, customTitle, aiTitle });
        const title = customTitle || aiTitle || names.get(id) || `Claude Code chat ${info.mtime.toISOString().slice(0, 10)} (${id.slice(0, 8)})`;
        if (known.has(id) && known.get(id).mtime >= info.mtimeMs) continue;
        known.set(id, { filename, root, title, mtime: info.mtimeMs });
      }
    }
    for (const [id, file] of known) results.push({ id, title: file.title, updatedAt: new Date(file.mtime).toISOString() });
    return results.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }
  async function get(id) {
    const file = known.get(id);
    if (!file) throw new Error("Scan sessions again before opening this session.");
    const resolved = await realpath(file.filename);
    if (!resolved.startsWith(file.root + path.sep)) throw new Error("Session path is outside its storage folder.");
    return { ...parseClaudeCodeJsonl(await readLines(resolved)), id, title: file.title };
  }
  return { list, get };
}
