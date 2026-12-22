import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicReplace, inspectTarget } from "./snippet-file.mjs";

const SKILL_FILE = "SKILL.md";

/**
 * Resolve the project skills directory for an agent ID.
 * @param {string | undefined} agent
 */
export function skillDestination(agent) {
  const dir = agent === "claude-code" ? ".claude" : ".agents";
  return join(dir, "skills", "sfd", SKILL_FILE);
}

/**
 * Copy the bundled sfd skill into the project's agent skills directory without
 * invoking external installers or the network.
 * @param {string} cwd
 * @param {string} source
 * @param {string | undefined} agent
 */
export async function installSkill(cwd, source, agent) {
  const sourceFile = join(source, SKILL_FILE);
  const content = readFileSync(sourceFile);
  const target = join(cwd, skillDestination(agent));
  let destination;
  try {
    destination = inspectTarget(target);
    if (destination.mode !== undefined && readFileSync(destination.target).equals(content)) {
      return { path: target, status: "unchanged" };
    }
    mkdirSync(dirname(destination.target), { recursive: true });
    atomicReplace(destination, content);
    return { path: target, status: destination.mode === undefined ? "created" : "updated" };
  } catch (e) {
    throw new Error(`Cannot install sfd skill at ${target}: ${e.message}`);
  }
}
