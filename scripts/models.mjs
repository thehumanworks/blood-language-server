import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";

for (const name of readdirSync("spec").sort()) {
  if (name === "coordinates.py") continue; // Optional SMT proof has its own locked interpreter.
  if (!/\.(py|mjs)$/.test(name)) continue;
  const cmd = name.endsWith(".py") ? "python3" : process.execPath;
  const result = spawnSync(cmd, [`spec/${name}`], { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(1);
}
