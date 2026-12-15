import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { UsageError } from "./usage-error.mjs";

const SKILLS_PACKAGE = "skills@1.11.0";
const SKILL = "sfd";
const NPX_REQUIRED = "Cannot find npx. Install Node.js 22.20 or newer with npm, then make sure npx is on PATH.";

function npxCommand() {
  if (process.platform !== "win32") return { command: "npx", prefix: [] };
  // npm ships a batch shim on Windows. Use its sibling Node entry point to
  // pass arguments without cmd.exe parsing paths or flags.
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const native = resolve(dir, "npx.exe");
    if (existsSync(native)) return { command: native, prefix: [] };
    const script = resolve(dir, "node_modules", "npm", "bin", "npx-cli.js");
    if (existsSync(resolve(dir, "npx.cmd")) && existsSync(script)) {
      return { command: process.execPath, prefix: [script] };
    }
  }
  throw new UsageError(NPX_REQUIRED);
}

/**
 * @param {string} cwd
 * @param {string} source
 * @param {string | undefined} agent
 * @param {boolean} yes
 */
export async function installSkill(cwd, source, agent, yes) {
  const { command, prefix } = npxCommand();
  const args = [...prefix, "--yes", SKILLS_PACKAGE, "add", source, "--skill", SKILL,
    "--project", "--copy", "--no-lockfile", "--no-gitignore", "--no-config"];
  if (agent) args.push("--agent", agent);
  if (yes) args.push("--yes");

  await new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, stdio: ["inherit", "pipe", "inherit"], windowsHide: true });
    let tail = "";
    let cancelled = false;
    let installed = false;
    child.stdout.setEncoding("utf8").on("data", chunk => {
      // The pinned CLI reports interactive cancellation with exit code zero.
      // Forward prompts and watch for its result while keeping stdin on the TTY.
      const output = tail + chunk;
      const plain = stripVTControlCharacters(output);
      cancelled ||= plain.includes("Installation cancelled");
      installed ||= /\bInstalled 1 skill\b/.test(plain);
      tail = output.slice(-128);
    }).pipe(process.stdout, { end: false });
    child.once("error", error => {
      const missing = "code" in error && error.code === "ENOENT";
      reject(missing ? new UsageError(NPX_REQUIRED) : new Error(`Cannot run npx: ${error.message}`));
    });
    child.once("close", (code, signal) => {
      if (signal || cancelled) reject(new Error(`Skill installation cancelled${signal ? ` (${signal})` : ""}.`));
      else if (code !== 0) reject(new Error(`Skills exited with status ${code}. Check the installer output and retry.`));
      else if (!installed) reject(new Error("Skills did not report an installed skill. Check the installer output and retry."));
      else resolve(undefined);
    });
  });
}
