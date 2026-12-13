import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createLocalSessions, localSessionsMiddleware, LOCAL_APP_VERSION } from "./localSessions.js";
import { LOCAL_PORT } from "../src/appConfig.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
const built = JSON.parse(await readFile(path.join(root, "build-info.json"), "utf8"));
if (built.version !== LOCAL_APP_VERSION) throw new Error("The built website does not match this server version. Build the app or unzip a matching download first.");
const port = Number(process.env.AI_EXPORTER_PORT || LOCAL_PORT);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("AI_EXPORTER_PORT must be an integer from 1024 through 65535.");
const address = `http://127.0.0.1:${port}/ai-chat-exporter/?source=codex`;
const store = createLocalSessions();
const api = localSessionsMiddleware(store);
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".zip": "application/zip", ".png": "image/png", ".json": "application/json", ".shortcut": "application/octet-stream" };
const server = http.createServer((req, res) => {
  api(req, res, async () => {
    try {
      const url = new URL(req.url, address);
      // Local session access requires the numeric loopback origin.
      const entry = url.pathname === "/" || url.pathname === "/ai-chat-exporter" ||
        (url.pathname === "/ai-chat-exporter/" && req.headers.host === `localhost:${port}`);
      if (entry && (req.method === "GET" || req.method === "HEAD")) {
        const target = new URL(address);
        if (url.search) target.search = url.search;
        res.writeHead(302, { Location: target.href, "Cache-Control": "no-store" });
        res.end();
        return;
      }
      const relative = decodeURIComponent(url.pathname).replace(/^\/ai-chat-exporter\/?/, "");
      const filename = path.resolve(root, relative || "index.html");
      if (filename !== root && !filename.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
      const file = (await stat(filename)).isDirectory() ? path.join(filename, "index.html") : filename;
      res.setHeader("Content-Type", mime[path.extname(file)] || "application/octet-stream");
      res.setHeader("Cache-Control", "no-store");
      res.end(await readFile(file));
    } catch { res.writeHead(404); res.end("File not found. Build the app first with npm run build."); }
  });
});
function openBrowser() { if (process.argv.includes("--open")) spawn(process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open", [address], { stdio: "ignore" }).on("error", () => {}); }
server.on("error", async error => {
  if (error.code !== "EADDRINUSE") { console.error(error.message); process.exitCode = 1; return; }
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/local-sessions?status=1`, { headers: { "X-AI-Exporter": "local-sessions" }, signal: AbortSignal.timeout(3000) });
    const info = await response.json();
    if (info.app === "ai-chat-exporter" && info.version === LOCAL_APP_VERSION) { console.log(`The local app is already running at ${address}`); openBrowser(); return; }
  } catch { /* Never silently open an older exporter or an unrelated app. */ }
  console.error("An older exporter or another app is using this address. Close the previous exporter launcher window, then open this launcher again.");
  process.exitCode = 1;
});
server.listen(port, "127.0.0.1", () => {
  console.log(`AI Chat Exporter is ready: ${address}\nKeep this window open while exporting. Press Ctrl+C to stop.`);
  openBrowser();
  // Read Claude Code chat names now, so the first list is ready when the page
  // asks. At login this runs in the background service with no page open.
  store.list("claude-code").catch(() => { /* The page's own list reports any error. */ });
});
