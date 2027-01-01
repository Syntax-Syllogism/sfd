import { parseArgs } from "node:util";
import { resolve, relative, isAbsolute } from "node:path";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { COMMANDS } from "../commands.mjs";
import { toCsv } from "../format.mjs";
import { UsageError } from "../usage-error.mjs";

/** @param {{plugins: any[]}} [table] */
export function pluginCommands(table = { plugins: [] }) {
  return table.plugins.flatMap(plugin => plugin.commands.map((/** @type {any} */ command) => ({
    ...command, name: command.name.join(" "), args: "[flags]", plugin: plugin.name, root: plugin.root
  })));
}

/**
 * Sorted unique top-level plugin command prefixes (e.g. ["warden"]).
 * @param {{plugins: any[]}} [table]
 * @returns {string[]}
 */
export function pluginPrefixes(table = { plugins: [] }) {
  return [...new Set(pluginCommands(table).map(command => command.name.split(" ")[0]))].sort();
}

/**
 * Sorted unique group and subgroup prefixes (e.g. ["warden", "warden persona"]).
 * @param {{plugins: any[]}} [table]
 * @returns {string[]}
 */
export function pluginGroupPrefixes(table = { plugins: [] }) {
  const prefixes = new Set();
  for (const command of pluginCommands(table)) {
    const words = command.name.split(" ");
    for (let i = 1; i < words.length; i++) prefixes.add(words.slice(0, i).join(" "));
  }
  return [...prefixes].sort();
}

/** @param {any[]} plugins */
export function mergeTables(plugins) {
  const builtIns = new Set(COMMANDS.map(c => c.name.split(" ")[0]));
  const owners = new Map();
  return plugins.map(plugin => {
    const problems = [...(plugin.problems ?? [])];
    const commands = plugin.commands.filter((/** @type {any} */ command) => {
      const name = command.name.join(" ");
      if (builtIns.has(command.name[0])) { problems.push(`Command ${name} conflicts with built-in`); return false; }
      const owner = owners.get(name);
      if (owner) { problems.push(`Command ${name} conflicts with ${owner}`); return false; }
      owners.set(name, plugin.name);
      return true;
    });
    return { ...plugin, commands, problems };
  });
}

/**
 * @param {string[]} argv
 * @param {{plugins: any[]}} [table]
 */
export function matchCommand(argv, table) {
  return pluginCommands(table).sort((a, b) => b.name.split(" ").length - a.name.split(" ").length)
    .find(command => command.name.split(" ").every((/** @type {string} */ word, /** @type {number} */ index) => argv[index] === word));
}

/** @param {string} left @param {string} right @param {number} width */
function formatRow(left, right, width) {
  if (!right) return `  ${left}`;
  const col = `  ${left}`;
  if (col.length + 2 <= width) return `${col.padEnd(width)}${right}`;
  return `${col}\n${" ".repeat(width)}${right}`;
}

/**
 * Render grouped help for a plugin prefix or subgroup (e.g. ["warden"] or ["warden", "persona"]).
 * Returns undefined when no plugin command starts with prefixWords.
 * @param {string[]} prefixWords
 * @param {{plugins: any[]}} [table]
 * @returns {string | undefined}
 */
export function pluginGroupHelp(prefixWords, table) {
  if (!prefixWords.length) return undefined;
  const matching = pluginCommands(table)
    .filter(command => {
      const words = command.name.split(" ");
      return words.length >= prefixWords.length && prefixWords.every((word, i) => words[i] === word);
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  if (!matching.length) return undefined;

  const prefix = prefixWords.join(" ");
  const hasDeeper = new Set(
    matching
      .map(command => command.name.split(" "))
      .filter(words => words.length > prefixWords.length + 1)
      .map(words => words[prefixWords.length])
  );
  /** @type {any[]} */
  const direct = [];
  /** @type {Map<string, any[]>} */
  const subgroups = new Map();
  for (const command of matching) {
    const words = command.name.split(" ");
    if (words.length === prefixWords.length) {
      direct.push(command);
    } else if (words.length === prefixWords.length + 1 && !hasDeeper.has(words[prefixWords.length])) {
      direct.push(command);
    } else {
      const nextWord = words[prefixWords.length];
      if (!subgroups.has(nextWord)) subgroups.set(nextWord, []);
      subgroups.get(nextWord)?.push(command);
    }
  }

  const maxName = Math.max(...matching.map(command => command.name.length));
  const width = Math.min(34, Math.max(24, maxName + 4));
  const sections = [`Usage: sfd ${prefix} <command> [flags]`];
  if (direct.length) {
    sections.push(["Commands:", ...direct.map(command => formatRow(command.name, command.summary, width))].join("\n"));
  }
  for (const name of [...subgroups.keys()].sort()) {
    const entries = subgroups.get(name) ?? [];
    sections.push([`${name}:`, ...entries.map(command => formatRow(command.name, command.summary, width))].join("\n"));
  }
  sections.push(`Run 'sfd ${prefix} <command> --help' for details.`);
  return sections.join("\n\n");
}

/** @param {any} command */
export function hasPluginAsyncFlag(command) {
  return Boolean(command?.flags?.some((/** @type {any} */ flag) =>
    flag.name === "async" && (flag.option !== undefined || flag.type !== "boolean" || Boolean(flag.multiple))
  ));
}

/** @param {any} command */
function isKnownReadOnly(command) {
  return Array.isArray(command?.effects)
    && command.effects.length > 0
    && command.effects.every((/** @type {any} */ effect) => effect === "read" || effect === "local-write");
}

/**
 * @param {any} [command]
 * @returns {Record<string, any>}
 */
export function buildCommandOptions(command) {
  /** @type {Record<string, any>} */
  const options = Object.fromEntries((command?.flags ?? []).map((/** @type {any} */ flag) => [flag.name, {
    type: flag.type === "boolean" ? "boolean" : "string", ...(flag.char ? { short: flag.char } : {}), multiple: flag.multiple ?? false
  }]));
  /** @param {string} name */
  const declaredShort = name => {
    const ch = options[name]?.short;
    return ch && ch !== "o" && ch !== "h" ? ch : undefined;
  };
  /** @param {string} name @param {"string" | "boolean"} type */
  const hostOption = (name, type) => {
    const short = declaredShort(name);
    return { type, ...(short ? { short } : {}) };
  };
  const hasDeclaredAsync = Boolean(command?.flags?.some((/** @type {any} */ flag) => flag.name === "async"));
  Object.assign(options, {
    "target-org": { type: "string", short: "o" },
    "api-version": hostOption("api-version", "string"),
    confirm: { type: "string" },
    json: hostOption("json", "boolean"),
    plan: hostOption("plan", "boolean"),
    ...(!hasDeclaredAsync ? { async: { type: "boolean" } } : {}),
    quiet: hostOption("quiet", "boolean"),
    help: { type: "boolean", short: "h" }
  });
  return options;
}

const HOST_COMMON_FLAGS = new Set(["target-org", "api-version", "confirm", "json", "plan", "quiet", "help"]);

/** @param {any} value */
function canonicalIntegerChoice(value) {
  const str = String(value).trim();
  if (!str) return undefined;
  const num = Number(str);
  return Number.isSafeInteger(num) ? String(num) : undefined;
}

/** @param {any} flag */
function displayChoices(flag) {
  if (!Array.isArray(flag.choices)) return [];
  if (flag.type !== "integer") return flag.choices;
  return [...new Set(flag.choices.map((/** @type {string} */ choice) => canonicalIntegerChoice(choice) ?? choice))];
}

/**
 * @param {string[]} argv
 * @param {any} command
 * @param {string} [cwd]
 * @param {{ validateHelp?: boolean }} [parseOptions]
 * @returns {{ values: Record<string, any>, options: Record<string, unknown>, hostAsync: boolean }}
 */
export function parseCommand(argv, command, cwd = process.cwd(), { validateHelp = false } = {}) {
  const options = buildCommandOptions(command);
  const pluginAsync = hasPluginAsyncFlag(command);
  const helpHint = `Run 'sfd ${command.name} --help'.`;
  const hasDryRunFlag = Boolean(command?.flags?.some((/** @type {any} */ flag) => flag.name === "dry-run"));
  /** @type {Record<string, any>} */
  let values;
  /** @type {string[]} */
  let positionals;
  try {
    ({ values, positionals } = parseArgs({ args: argv.slice(command.name.split(" ").length), options, allowPositionals: true }));
  } catch (error) {
    const err = /** @type {NodeJS.ErrnoException} */ (error);
    if (err?.code?.startsWith?.("ERR_PARSE_ARGS")) {
      if (err.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION") {
        const opt = /Unknown option '([^']+)'/.exec(err.message)?.[1];
        if (opt === "--dry-run" && !hasDryRunFlag) {
          const hint = isKnownReadOnly(command)
            ? "This command only reads and needs no preview."
            : "Use --plan to preview changes.";
          throw new UsageError(`Unknown option '--dry-run' for 'sfd ${command.name}'. ${hint} ${helpHint}`);
        }
        throw new UsageError(`Unknown option${opt ? ` '${opt}'` : ""} for 'sfd ${command.name}'. ${helpHint}`);
      }
      const message = err.message.split(/\.\s+To specify/)[0].replace(/\.?$/, ".");
      throw new UsageError(`${message} ${helpHint}`);
    }
    throw error;
  }
  if (positionals.length) throw new UsageError(`Plugin command 'sfd ${command.name}' does not accept positional arguments. ${helpHint}`);
  if (values.help && !validateHelp) return { values, options: {}, hostAsync: false };
  /** @type {Record<string, unknown>} */
  const parsed = {};
  for (const flag of command.flags) {
    const value = values[flag.name];
    if (value === undefined) {
      if (flag.required) throw new UsageError(`Missing required --${flag.name}. ${helpHint}`);
      continue;
    }
    const convert = (/** @type {any} */ item) => {
      if (flag.type === "integer") {
        if (!String(item).trim() || !Number.isSafeInteger(Number(item))) throw new UsageError(`--${flag.name} must be an integer. ${helpHint}`);
        return Number(item);
      }
      return ["file", "directory"].includes(flag.type) ? resolve(cwd, item) : item;
    };
    const rawItems = Array.isArray(value) ? value : [value];
    const convertedItems = rawItems.map(convert);
    if (Array.isArray(flag.choices) && flag.choices.length > 0) {
      const allowed = displayChoices(flag);
      for (let i = 0; i < rawItems.length; i++) {
        const candidate = flag.type === "integer" ? String(convertedItems[i]) : String(rawItems[i]);
        if (!allowed.includes(candidate)) {
          throw new UsageError(`Invalid value '${rawItems[i]}' for --${flag.name}. Valid values: ${allowed.join(", ")}. ${helpHint}`);
        }
      }
    }
    if (flag.option) Object.defineProperty(parsed, flag.option, { value: Array.isArray(value) ? convertedItems : convertedItems[0], enumerable: true });
  }
  return { values, options: parsed, hostAsync: !pluginAsync && Boolean(values.async) };
}

/**
 * Validate host flag combinations for a parsed direct plugin invocation.
 * @param {{ values: Record<string, any>, hostAsync: boolean }} parsed
 */
export function validateCommandInvocation({ values, hostAsync }) {
  if (hostAsync && values.plan) throw new UsageError("--async cannot be combined with --plan.");
}

/**
 * Split a CLI example string into argv words, respecting single and double quotes.
 * Does not depend on src/rewrite.mjs (which imports src/cli/index.mjs).
 * @param {string} source
 * @returns {string[]}
 */
export function splitExampleArgs(source) {
  /** @type {string[]} */
  const words = [];
  let i = 0;
  while (i < source.length) {
    while (i < source.length && /[ \t\r\n]/.test(source[i])) i++;
    if (i >= source.length) break;
    let value = "";
    let mode = "";
    while (i < source.length) {
      const ch = source[i];
      if (!mode && /[ \t\r\n]/.test(ch)) break;
      if (ch === "'" && mode !== '"') { mode = mode === "'" ? "" : "'"; i++; continue; }
      if (ch === '"' && mode !== "'") { mode = mode === '"' ? "" : '"'; i++; continue; }
      if (ch === "\\" && mode !== "'") {
        if (++i === source.length) throw new Error("incomplete escape in example");
        if (mode === '"' && !/["\\]/.test(source[i])) value += "\\";
        value += source[i++];
        continue;
      }
      value += ch;
      i++;
    }
    if (mode) throw new Error("unclosed quote in example");
    words.push(value);
  }
  return words;
}

/**
 * Validate declared examples in a CLI table by parsing each command invocation.
 * @param {any} table
 * @returns {string[]}
 */
export function checkCliExamples(table) {
  /** @type {string[]} */
  const problems = [];
  if (!Array.isArray(table?.commands)) return problems;
  for (const command of table.commands) {
    if (!command || typeof command !== "object" || !Array.isArray(command.examples) || !Array.isArray(command.name) || !Array.isArray(command.flags)) {
      continue;
    }
    const name = command.name.join(" ");
    const expectedPrefix = ["sfd", ...command.name];
    const normalized = { ...command, name };
    for (const [index, example] of command.examples.entries()) {
      if (!example || typeof example !== "object" || typeof example.command !== "string" || !example.command.trim()) {
        continue;
      }
      /** @type {string[]} */
      let words;
      try {
        words = splitExampleArgs(example.command);
      } catch (error) {
        problems.push(`${command.operation}: examples[${index}]: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      const matchesPrefix = words.length >= expectedPrefix.length
        && expectedPrefix.every((word, i) => words[i] === word);
      if (!matchesPrefix) {
        problems.push(`${command.operation}: examples[${index}]: must start with "sfd ${name}"`);
        continue;
      }
      try {
        validateCommandInvocation(parseCommand(words.slice(1), normalized, process.cwd(), { validateHelp: true }));
      } catch (error) {
        problems.push(`${command.operation}: examples[${index}]: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  return problems;
}

/** @param {any} flag */
function flagSignature(flag) {
  const short = flag.char ? `-${flag.char}, ` : "";
  if (flag.type === "boolean") return `${short}--${flag.name}`;
  const choices = displayChoices(flag);
  const value = choices.length > 0
    ? `<${choices.join("|")}>`
    : `<${flag.type}>`;
  return `${short}--${flag.name} ${value}`;
}

/** @param {any} flag @param {string} [defaultDescription] */
function flagDetail(flag, defaultDescription) {
  const parts = [];
  const description = flag.description ?? defaultDescription;
  if (description) parts.push(description);
  if (flag.required) parts.push("(required)");
  if (flag.default !== undefined && !(flag.type === "boolean" && flag.default === false)) {
    parts.push(`(default: ${flag.default})`);
  }
  return parts.join(" ");
}

/** @param {any} command */
export function pluginManual(command) {
  const sections = [`Usage: sfd ${command.name} [flags]`, command.summary];
  if (command.description) sections.push(command.description);

  const effects = Array.isArray(command.effects) && command.effects.length > 0
    ? command.effects.join(", ")
    : "not loaded; run 'sfd plugin list' to cache effects";
  sections.push(`Effects: ${effects}`);

  const pluginOwnedAsync = hasPluginAsyncFlag(command);
  const isSharedFlag = (/** @type {any} */ flag) =>
    HOST_COMMON_FLAGS.has(flag.name) || (flag.name === "async" && !pluginOwnedAsync);
  const commandFlags = [];
  /** @type {Map<string, any>} */
  const sharedDeclared = new Map();
  for (const flag of command.flags ?? []) {
    if (isSharedFlag(flag)) {
      if (flag.name !== "confirm" && !sharedDeclared.has(flag.name)) sharedDeclared.set(flag.name, flag);
    } else {
      commandFlags.push(flag);
    }
  }
  /** @type {Array<{ name: string, char?: string, placeholder?: string, desc: string }>} */
  const hostDefaults = [
    { name: "target-org", char: "o", placeholder: "<alias>", desc: "Org alias or username (default: sf target-org config)" },
    { name: "api-version", placeholder: "<version>", desc: "Override Salesforce API version" },
    { name: "confirm", placeholder: "<hash>", desc: "Confirm a policy approval (only when the safety policy asks)" },
    { name: "json", desc: "Print the raw JSON response" },
    ...(!isKnownReadOnly(command) ? [{ name: "plan", desc: "Preview without applying (sf's --dry-run)" }] : []),
    ...(!pluginOwnedAsync ? [{ name: "async", desc: "Run as a background job" }] : []),
    { name: "quiet", desc: "Suppress progress output" },
    { name: "help", char: "h", desc: "Show this help" }
  ];
  const effectiveOptions = buildCommandOptions(command);
  const commonEntries = hostDefaults.map(entry => {
    const declared = sharedDeclared.get(entry.name);
    const char = effectiveOptions[entry.name]?.short;
    const short = char ? `-${char}, ` : "";
    if (!declared) {
      const placeholder = entry.placeholder ? ` ${entry.placeholder}` : "";
      return [`${short}--${entry.name}${placeholder}`, entry.desc];
    }
    const choices = displayChoices(declared);
    const placeholder = choices.length > 0
      ? ` <${choices.join("|")}>`
      : entry.placeholder ? ` ${entry.placeholder}` : "";
    const fallbackDesc = entry.name === "target-org" && declared.default !== undefined
      ? "Org alias or username"
      : entry.desc;
    return [`${short}--${entry.name}${placeholder}`, flagDetail(declared, fallbackDesc)];
  });
  const flagWidth = Math.min(34, Math.max(
    28,
    ...commandFlags.map((/** @type {any} */ flag) => flagSignature(flag).length + 4),
    ...commonEntries.map(([sig]) => sig.length + 4)
  ));

  if (commandFlags.length > 0) {
    sections.push([
      "Options:",
      ...commandFlags.map((/** @type {any} */ flag) => formatRow(flagSignature(flag), flagDetail(flag), flagWidth))
    ].join("\n"));
  }

  if (Array.isArray(command.notes) && command.notes.length > 0) {
    sections.push(["Notes:", ...command.notes.map((/** @type {string} */ note) => `  - ${note}`)].join("\n"));
  }

  sections.push([
    "Common options:",
    ...commonEntries.map(([sig, desc]) => formatRow(sig, desc, flagWidth))
  ].join("\n"));

  if (Array.isArray(command.examples) && command.examples.length > 0) {
    const exampleLines = ["Examples:"];
    for (const example of command.examples) {
      exampleLines.push(`  ${example.command}`);
      if (example.description) exampleLines.push(`    ${example.description}`);
    }
    sections.push(exampleLines.join("\n"));
  }

  if (command.agentTip) {
    sections.push(`Tips for agents:\n  ${command.agentTip.replace(/^: /, "")}`);
  }

  if (command.docs) sections.push(`Docs: ${command.docs}`);

  const words = command.name.split(" ");
  const seeAlso = words.length > 1
    ? [`sfd help ${words.slice(0, -1).join(" ")}`, "sfd help -a"]
    : ["sfd help -a"];
  sections.push(`See also: ${seeAlso.join(", ")}.`);

  return sections.join("\n\n");
}

/**
 * @param {string} root
 * @param {string} file
 */
export function containedPath(root, file) {
  const target = realpathSync(resolve(root, file));
  const path = relative(realpathSync(root), target);
  if (path === ".." || path.startsWith("../") || path.startsWith("..\\") || isAbsolute(path)) throw new Error("Plugin file must stay inside plugin root");
  return target;
}

/**
 * @param {any} data
 * @param {any} command
 */
export async function formatPlugin(data, command) {
  if (typeof command.formatter === "object") {
    const mod = await import(pathToFileURL(containedPath(command.root, command.formatter.module)).href);
    if (typeof mod.default !== "function") throw new Error("Formatter must export a default function");
    const output = mod.default(data, { columns: undefined });
    if (typeof output !== "string") throw new Error("Formatter must return a string");
    return output;
  }
  const rows = Array.isArray(data) ? data : data?.items;
  if (command.formatter === "csv") return toCsv(rows ?? [data]);
  if (command.formatter === "table" && rows?.length) {
    const columns = Object.keys(rows[0]);
    /** @type {string[][]} */
    const cells = [columns, ...rows.map((/** @type {any} */ row) => columns.map(key => String(row[key] ?? "")))];
    const widths = columns.map((_, i) => Math.max(...cells.map(row => row[i].length)));
    return cells.map(row => row.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n");
  }
  if (command.formatter === "summary" && typeof data?.summary === "string") return data.summary;
  return JSON.stringify(data, null, command.formatter === "json" ? 2 : 0) ?? "null";
}
