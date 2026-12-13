import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import JSZip from "jszip";
import "../chrome-extension/exportCore.js";
import { VERSION, localSources, SOURCE_NAMES } from "../src/appConfig.js";

const built = JSON.parse(await readFile("dist/build-info.json", "utf8"));
if (built.version !== VERSION) throw new Error("Build the site before packaging it. The existing build belongs to a different version.");
const manifest = JSON.parse(await readFile("chrome-extension/manifest.json", "utf8"));
if (manifest.version !== VERSION) throw new Error("Extension and app versions differ. Build one matching release.");

const output = path.resolve("dist/downloads");
await mkdir(output, { recursive: true });
async function addTree(zip, directory, prefix = directory) {
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (item.name.startsWith(".") || item.name === "downloads" || item.isSymbolicLink()) continue;
    const filename = path.join(directory, item.name);
    const name = prefix + "/" + item.name;
    if (item.isDirectory()) await addTree(zip, filename, name);
    else zip.file(name, await readFile(filename), { unixPermissions: item.name.endsWith(".command") ? "100755" : "100644" });
  }
}
const extension = new JSZip();
await addTree(extension, "chrome-extension", "ai-chat-exporter-extension");
globalThis.AIChatExporterCore.stampZip(extension);
await writeFile(path.join(output, "ai-chat-exporter-extension.zip"), await extension.generateAsync({ type: "nodebuffer", platform: "UNIX", compression: "DEFLATE" }));
const local = new JSZip();
for (const directory of ["dist", "server", "src/parsers"]) await addTree(local, directory, "ai-chat-exporter-local/" + directory);
local.file("ai-chat-exporter-local/src/appConfig.js", await readFile("src/appConfig.js"));
// The local UI offers both downloads. Include exactly these, never the Mac
// archive itself or anything else left in dist/downloads from a prior run.
for (const name of ["ai-chat-exporter-extension.zip", "Save Google AI Chat.shortcut"]) {
  local.file("ai-chat-exporter-local/dist/downloads/" + name, await readFile(path.join(output, name)));
}
local.file("ai-chat-exporter-local/Open AI Chat Exporter.command", await readFile("Open AI Chat Exporter.command"), { unixPermissions: "100755" });
local.file("ai-chat-exporter-local/START HERE.txt", `AI Chat Exporter ${VERSION}\n\nUnzip this folder. Double-click Open AI Chat Exporter.command. Requires Node.js 22.15 or newer: https://nodejs.org/en/download\n\nThe app runs only on this computer. Choose ${localSources().map(s => SOURCE_NAMES[s]).join(", ")} to find saved chats. No terminal commands or npm install are needed. Keep the launcher window open while using the app.\n`);
globalThis.AIChatExporterCore.stampZip(local);
await writeFile(path.join(output, "ai-chat-exporter-local.zip"), await local.generateAsync({ type: "nodebuffer", platform: "UNIX", compression: "DEFLATE" }));
console.log("Built extension and local app downloads with current file and folder timestamps.");
