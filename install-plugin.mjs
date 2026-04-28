import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const vaultPath = process.argv[2];
if (!vaultPath) {
  throw new Error("Usage: node install-plugin.mjs /path/to/ObsidianVault");
}

const sourceDir = path.resolve("obsidian-plugin");
const targetDir = path.join(path.resolve(vaultPath), ".obsidian", "plugins", "telegram-vault-bridge");

await fs.mkdir(targetDir, { recursive: true });
for (const file of ["main.js", "manifest.json", "styles.css"]) {
  await fs.copyFile(path.join(sourceDir, file), path.join(targetDir, file));
}

console.log(`Installed plugin to ${targetDir}`);
