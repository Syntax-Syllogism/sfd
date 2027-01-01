import { split } from "./shell.mjs";
import { cliCommands, SF_JSON_COMMANDS } from "./cli/index.mjs";
import { SF_FLAG } from "./cli/sf-rewrite.mjs";
import { synchronousTestError } from "./test-options.mjs";

// This is deliberately a literal-shell subset. Unknown shell syntax stays with sf.
/**
 * The policy view of one rewritten call.
 * @typedef {{ operation: string, args: { org?: string, method?: string }, effects?: string[] }} PolicyCall
 */
/**
 * Result of rewriting a command. A skipped command has only `skip`.
 * @typedef {{ skip?: string, command?: string, reason?: string, rewritten?: number, skipped?: string[], complete?: boolean,
 *   policyCalls?: PolicyCall[], policyCall?: PolicyCall }} RewriteResult
 */
/**
 * Result of mapping one sf argv to sfd. A skipped mapping has only `skip`.
 * @typedef {{ skip?: string, command?: string, policyCall?: PolicyCall, apex?: boolean, subcommand?: string,
 *   json?: boolean, format?: boolean, file?: boolean }} MappedArgs
 */
/** @typedef {{ plugins: any[] }} CommandTable */

const quote = (/** @type {string} */ value) => `'${value.replaceAll("'", "'\\''")}'`;
/** @param {string} reason */
const skip = reason => ({ skip: reason });

/**
 * @param {string} source
 * @returns {{ value?: string, op?: string, start: number, end: number }[]}
 */
export function lex(source) {
  const tokens = [];
  let i = 0;
  while (i < source.length) {
    if (/[ \t\r]/.test(source[i])) { i++; continue; }
    const start = i;
    const op = /^(?:2>&1|2>\/dev\/null|&&|\|\||>>|<<|[|;&<>\n])/.exec(source.slice(i));
    if (op) {
      tokens.push({ op: op[0], start, end: i += op[0].length });
      continue;
    }
    let value = "", mode = "";
    while (i < source.length) {
      const c = source[i];
      if (!mode && /[ \t\r\n|;&<>]/.test(c)) break;
      if (c === "'" && mode !== '"') { mode = mode === "'" ? "" : "'"; i++; continue; }
      if (c === '"' && mode !== "'") { mode = mode === '"' ? "" : '"'; i++; continue; }
      if (c === "\\" && mode !== "'") {
        if (++i === source.length) throw Error("incomplete escape");
        if (mode === '"' && !/[\$`"\\]/.test(source[i])) value += "\\";
        value += source[i++];
        continue;
      }
      if (mode !== "'" && /[$`]/.test(c)) throw Error("shell expansion or command substitution");
      if (!mode && /[(){}*?\[\]~#]/.test(c)) throw Error("unsupported shell syntax");
      value += c; i++;
    }
    if (mode) throw Error("unclosed quote");
    tokens.push({ value, start, end: i });
  }
  return tokens;
}

// Built-in sf-to-sfd mappings live on the CLI adapters in src/cli/*.mjs.
// Sort longest prefix first so shorter commands (e.g. `apex run`) never shadow
// longer ones (e.g. `apex run test`).
const mappings = cliCommands
  .filter(command => command.sf)
  .map(command => ({
    sf: command.sf.command,
    sfd: command.name,
    op: command.op,
    flags: command.sf.flags,
    ...(command.sf.required ? { required: command.sf.required } : {}),
    ...(command.sf.requiredFlags ? { requiredFlags: command.sf.requiredFlags } : {}),
    ...(command.sf.oneOf ? { oneOf: command.sf.oneOf } : {}),
    ...(command.sf.positional ? { positional: command.sf.positional } : {})
  }))
  .sort((a, b) => b.sf.split(" ").length - a.sf.split(" ").length);

/** @param {CommandTable} [table] */
export function allMappings(table = { plugins: [] }) {
  // --confirm is never forwarded: an sf flag cannot carry an sfd hash, and forwarding would bypass deny rules for sfd --confirm.
  const plugin = table.plugins.flatMap(p => p.commands.filter((/** @type {any} */ c) => c.sf).map((/** @type {any} */ c) => ({
    sf: c.sf.join(" "), sfd: c.name.join(" "), plugin: true, effects: c.effects?.length ? c.effects : ["org-write"],
    requiredFlags: c.flags.filter((/** @type {any} */ f) => f.required).map((/** @type {any} */ f) => f.name),
    flags: [SF_FLAG.org, ["json", "--json", false], ["api-version", "--api-version", true], ...c.flags.filter((/** @type {any} */ f) => !["target-org", "json", "api-version", "confirm"].includes(f.name)).map((/** @type {any} */ f) =>
      [[f.char, f.name].filter(Boolean).join(" "), `--${f.name}`, f.type !== "boolean", f.multiple])]
  })));
  return [...mappings, ...plugin.sort((a, b) => b.sf.split(" ").length - a.sf.split(" ").length)];
}

/**
 * @param {string[]} argv
 * @param {(value: string) => string} quoteValue
 * @param {CommandTable} [table]
 * @returns {MappedArgs}
 */
function mapArgs(argv, quoteValue, table) {
  /** @type {any} */
  const mapping = allMappings(table).find(m => m.sf.split(" ").every((/** @type {string} */ v, /** @type {number} */ i) => argv[i] === v));
  if (!mapping) return skip("unsupported sf command");
  const args = argv.slice(mapping.sf.split(" ").length);
  /** @type {Map<string, string[]>} */
  const seen = new Map();
  /** @type {string[]} */
  const output = [], positionals = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-")) { positionals.push(arg); continue; }
    const match = /^(?:--([^=]+)|-([A-Za-z]))(?:=(.*))?$/.exec(arg);
    const name = match?.[1] ?? match?.[2];
    const spec = mapping.flags.find((/** @type {any[]} */ f) => f[0].split(" ").includes(name));
    if (!spec) return skip(`unsupported flag ${arg.split("=")[0]}`);
    const [names, target, takesValue, multiple] = spec;
    const key = names.split(" ")[0];
    if (seen.has(key) && !multiple) return skip(`duplicate flag ${arg.split("=")[0]}`);
    let values = [];
    if (takesValue) {
      const value = match[3] ?? args[++i];
      if (value === undefined || value === "") return skip(`missing value for ${arg}`);
      if (value.startsWith("-")) return skip(`unsupported value for ${arg}`);
      values.push(value);
      if (multiple && match[3] === undefined) {
        while (args[i + 1] !== undefined && !args[i + 1].startsWith("-")) values.push(args[++i]);
      }
    } else if (match[3] !== undefined) return skip(`unsupported boolean value ${arg}`);
    seen.set(key, multiple ? [...(seen.get(key) ?? []), ...values] : values);
    if (!mapping.plugin && key === "r") {
      if (mapping.sfd === "query" && values[0] === "csv") output.push("--csv");
      else if (!["human", "json"].includes(values[0])) return skip(`unsupported result format ${values[0]}`);
    }
    if (!mapping.plugin && key === "w" && (!Number.isFinite(Number(values[0])) || Number(values[0]) <= 0)) return skip("wait must be positive");
    if (target) {
      if (takesValue) for (const v of values) output.push(target, quoteValue(v));
      else output.push(target);
    }
  }
  if (mapping.sfd === "org list" && !seen.has("skip-connection-status")) output.push("--status");
  if (mapping.required && !seen.has(mapping.required)) return skip(`missing required ${mapping.required} flag`);
  const given = (/** @type {string} */ name) => seen.has(mapping.flags.find((/** @type {any[]} */ f) => f[0].split(" ").includes(name))[0].split(" ")[0]);
  for (const name of mapping.requiredFlags ?? []) {
    if (!given(name)) return skip(`missing required --${name} flag`);
  }
  if (mapping.oneOf && mapping.oneOf.filter(given).length !== 1) return skip(`needs exactly one of --${mapping.oneOf.join(" or --")}`);
  if (mapping.sfd === "agent activate") {
    const version = seen.get("version")?.[0];
    if (version !== undefined) {
      const number = Number(version);
      if (!/^\d+$/.test(version) || !Number.isSafeInteger(number) || number <= 0) return skip("activation version must be a positive integer");
    }
    // Without --json, sf asks which version to activate; sfd would pick one itself.
    if (version === undefined && !seen.has("json")) return skip("sf prompts for a version without --version");
  }
  // sf's parser refuses bad enum values, so leave its own error to it.
  if (!mapping.plugin && mapping.sfd.startsWith("agent test ")) {
    const format = seen.get("result-format")?.[0];
    if (format !== undefined && !["human", "json", "junit", "tap"].includes(format)) return skip(`unsupported result format ${format}`);
    const runner = seen.get("test-runner")?.[0];
    if (runner !== undefined && !["testing-center", "agentforce-studio"].includes(runner)) return skip(`unsupported test runner ${runner}`);
  }
  // sf asks before it replaces a test unless forced, --json or not.
  if (mapping.sfd === "agent test create" && !seen.has("force-overwrite")) return skip("sf prompts before replacing a test without --force-overwrite");
  // sf's parser refuses these pairs, so leave its own error to it.
  if (mapping.sfd === "agent publish authoring-bundle" && seen.has("v") && seen.has("concise")) return skip("verbose and concise are mutually exclusive");
  if (mapping.sfd === "agent preview end" && seen.has("n") && seen.has("authoring-bundle")) return skip("choose api-name or authoring-bundle");
  if (mapping.sfd === "agent preview start") {
    if (seen.has("use-live-actions") && seen.has("simulate-actions")) return skip("action modes are mutually exclusive");
    if (seen.has("authoring-bundle") && !seen.has("use-live-actions") && !seen.has("simulate-actions")) return skip("an authoring bundle needs an action mode");
  }
  if (mapping.sfd === "agent preview end") {
    // sf prompts before --all without --no-prompt; sfd cannot.
    if (seen.has("all")) {
      if (!seen.has("p")) return skip("ending all sessions needs --no-prompt");
      if (seen.has("session-id")) return skip("choose session-id or all");
    } else if (["n", "authoring-bundle"].filter(key => seen.has(key)).length !== 1) return skip("needs exactly one of --api-name or --authoring-bundle");
  }
  if (mapping.sfd === "list-metadata" && !seen.has("m")) return skip("metadata listing needs metadata-type");
  if (mapping.sfd === "deploy" && !seen.has("d") && !seen.has("m")) return skip("deploy needs source-dir or metadata");
  if (mapping.sfd === "retrieve" && ["d", "m", "x"].filter(key => seen.has(key)).length > 1) return skip("retrieve selectors are mutually exclusive");
  if (mapping.sfd === "test" && !seen.has("w") && !seen.has("y")) return skip("asynchronous tests need --wait or --synchronous");
  if (mapping.sfd === "test" && seen.has("y")) {
    const selectors = (/** @type {string} */ key) => seen.get(key)?.flatMap(value => value.split(",")).map(value => value.trim()).filter(Boolean);
    const error = synchronousTestError({
      classNames: selectors("n"), tests: selectors("t"), suiteNames: selectors("s"), testLevel: seen.get("l")?.[0]
    });
    if (error) return skip(`synchronous runs need one class: ${error}`);
  }
  if (mapping.sfd === "rest") {
    const method = seen.get("X")?.[0] ?? "GET";
    if (!["GET", "POST", "PUT", "PATCH", "HEAD", "DELETE", "OPTIONS", "TRACE"].includes(method)) return skip("unsupported REST method");
    // sf ignores a body with GET; sfd infers POST from a body instead.
    if (seen.has("b") && method === "GET") return skip("REST body with implicit or explicit GET is unsupported");
  }
  if (mapping.positional ? positionals.length !== 1 : positionals.length !== 0) return skip("unsupported positional arguments");
  let logTarget;
  if (mapping.sfd === "logs get") {
    if (seen.has("i") && seen.has("n")) return skip("choose log-id or number");
    if (seen.has("i")) logTarget = seen.get("i")[0];
    else if (seen.get("n")?.[0] === "1") logTarget = "latest";
    else return skip("log get needs log-id or --number 1");
  }
  const positional = logTarget ? [logTarget] : mapping.required ? seen.get(mapping.required) : positionals;
  // Protect sfd's own option parser from values that could be interpreted as options.
  if (positional.some((/** @type {string} */ v) => v.startsWith("-"))) return skip("unsupported positional value");
  return { command: ["sfd", mapping.sfd, ...positional.map(quoteValue), ...output].join(" "), policyCall: { operation: mapping.op ?? mapping.sfd, args: { org: seen.get("o")?.[0], method: seen.get("X")?.[0] }, ...(mapping.plugin ? { effects: mapping.effects } : {}) }, apex: mapping.sfd === "apex", subcommand: mapping.sfd, json: seen.has("json"), format: seen.has("r"), file: seen.has("f") };
}

/**
 * @param {unknown} command
 * @param {{ shell?: string, table?: CommandTable, includePolicy?: boolean }} [options]
 * @returns {RewriteResult}
 */
export function rewrite(command, { shell = "posix", table, includePolicy = false } = {}) {
  if (typeof command !== "string" || !command.trim()) return skip("empty command");
  try {
    /** @type {RewriteResult} */
    const result = shell === "powershell" ? rewritePowerShell(command, table) : shell === "posix" ? rewriteShell(command, table) : skip("unsupported shell");
    if (!includePolicy) delete result.policyCalls;
    return result;
  } catch (error) { return skip(error.message); }
}

/** @param {string} source */
function lexPowerShell(source) {
  /** @type {string[]} */
  const words = [];
  let i = 0;
  while (i < source.length) {
    if (/[ \t]/.test(source[i])) { i++; continue; }
    let value = "";
    const delimiter = source[i];
    if (delimiter === "'" || delimiter === '"') {
      i++;
      let closed = false;
      while (i < source.length) {
        const c = source[i++];
        if (c === delimiter) {
          if (delimiter === "'" && source[i] === "'") { value += "'"; i++; continue; }
          closed = true; break;
        }
        if (delimiter === '"' && /[$`]/.test(c)) throw Error("PowerShell expansion or escape");
        value += c;
      }
      if (!closed) throw Error("unclosed PowerShell quote");
    } else {
      while (i < source.length && !/[ \t]/.test(source[i])) {
        if (!/[A-Za-z0-9_\-.:=\\/+%*?~\[\]]/.test(source[i])) throw Error("unsupported PowerShell syntax");
        value += source[i++];
      }
    }
    if (i < source.length && !/[ \t]/.test(source[i])) throw Error("mixed PowerShell token");
    words.push(value);
  }
  return words;
}

/**
 * @param {string} command
 * @param {CommandTable} [table]
 * @returns {RewriteResult}
 */
function rewritePowerShell(command, table) {
  // Keep a strict subset that passes the same values through PowerShell 5.1 and 7.
  const source = command.replace(/^[ \t]+/, "").replace(/[ \t]*(?:\r?\n)?[ \t]*$/, "");
  if (/[\r\n\x00-\x08\x0b-\x1f\u2018-\u201e]/.test(source) || source.includes("--%")) return skip("unsupported PowerShell syntax");
  if (!/^sf(?:[ \t]|$)/.test(source)) return skip("not a plain sf invocation");
  const words = lexPowerShell(source);
  const quotePowerShell = (/** @type {string} */ value) => {
    if (!value || value.includes('"') || value.endsWith("\\")) throw Error("unsafe PowerShell native argument");
    return `'${value.replaceAll("'", "''")}'`;
  };
  const mapped = mapArgs(words.slice(1), quotePowerShell, table);
  if (mapped.skip) return mapped;
  if (mapped.apex && !mapped.file) return skip("PowerShell apex run needs a file");
  if (mapped.subcommand === "agent test results") return skip("agent test results stays with sf for its exit status");
  return { command: mapped.command, reason: "sfd: warm daemon", rewritten: 1, complete: true, skipped: [], policyCalls: [mapped.policyCall] };
}

/**
 * @param {string} text
 * @param {boolean} consumed
 * @param {boolean} stdin
 * @param {string} whole
 * @param {CommandTable} [table]
 * @returns {RewriteResult}
 */
function rewriteElement(text, consumed, stdin, whole, table) {
  let continued = "", single = false, double = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && !single) {
      if (text[i + 1] === "\n") { continued += "  "; i++; continue; }
      continued += c + (text[++i] ?? ""); continue;
    }
    if (c === "'" && !double) single = !single;
    if (c === '"' && !single) double = !double;
    if (c === "\n" && (single || double)) return skip("unsupported multiline command");
    if (c === "\n") { continued += text.slice(i); break; }
    continued += c;
  }
  const firstLine = continued.indexOf("\n");
  const head = firstLine < 0 ? continued : continued.slice(0, firstLine);
  const tokens = lex(head);
  const start = tokens[0]?.value?.startsWith("SF_TARGET_ORG=") ? 1 : 0;
  if (tokens[start]?.value !== "sf") return skip("not a plain sf invocation");
  /** @type {string[]} */
  const words = [], redirects = [];
  let heredoc = "";
  for (let i = start + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.op) {
      if (/^\d+$/.test(token.value) && tokens[i + 1]?.start === token.end && tokens[i + 1].op) return skip("unsupported redirection");
      words.push(token.value); continue;
    }
    if (["2>/dev/null", "2>&1"].includes(token.op)) redirects.push(token.op);
    else if ([">", ">>"].includes(token.op) && tokens[i + 1]?.value !== undefined) {
      consumed = true;
      redirects.push(`${token.op} ${head.slice(tokens[i + 1].start, tokens[i + 1].end)}`); i++;
    } else if (token.op === "<<" && tokens[i + 1]?.value) {
      if (heredoc) return skip("unsupported heredoc");
      heredoc = text.slice(token.start, tokens[i + 1].end) + (firstLine < 0 ? "" : text.slice(firstLine));
      i++;
    } else return skip("unsupported redirection");
  }
  const mapped = mapArgs(words, quote, table);
  if (mapped.skip) return mapped;
  if ((stdin || heredoc) && !mapped.apex) return skip("stdin is supported only for apex run");
  if (consumed) {
    if (!SF_JSON_COMMANDS.has(mapped.subcommand) || !mapped.json || mapped.format) return skip("sf output is piped or redirected without compatible JSON (unsupported redirection)");
    if (redirects.includes("2>&1")) return skip("stderr merged into consumed output");
    if (mapped.subcommand.startsWith("org") && /accessToken|sfdxAuthUrl/i.test(whole)) return skip("consumer may read a token sfd never prints");
    if (mapped.subcommand === "org list" && words.includes("--skip-connection-status")) mapped.command += " --skip-connection-status";
    // Only `org list` forwards --json; elsewhere the text may be part of a value.
    if (mapped.subcommand === "org list") mapped.command = mapped.command.replace(/ --json\b/, "");
    mapped.command += " --sf-json";
  }
  // sf's text-mode results exits 0 on an ERROR case, while sfd exits 1; leave plain calls to sf.
  if (mapped.subcommand === "agent test results" && !consumed) return skip("agent test results stays with sf for its exit status");
  if (!mapped.policyCall.args.org && start) mapped.policyCall.args.org = tokens[0].value.slice("SF_TARGET_ORG=".length);
  const prefix = head.slice(0, tokens[start].start);
  const trailing = heredoc && firstLine >= 0 ? "" : firstLine < 0 ? text.match(/\s*$/)[0] : text.slice(firstLine);
  // Redirections can write local files, and unquoted heredocs can expand shell code.
  return { complete: !redirects.length && !heredoc, policyCall: mapped.policyCall, command: prefix + mapped.command + redirects.map(r => ` ${r}`).join("") + (heredoc ? ` ${heredoc}` : "") + trailing };
}

/**
 * @param {string} command
 * @param {CommandTable} [table]
 * @returns {RewriteResult}
 */
function rewriteShell(command, table) {
  if (/SF_TEMP_SHOW_SECRETS/i.test(command)) return skip("consumer may read a token sfd never prints");
  const parsed = split(command);
  if (parsed.skip) return parsed;
  /** @type {{ start: number, end: number, text: string, policyCall: PolicyCall, complete?: boolean }[]} */
  const replacements = [];
  /** @type {string[]} */
  const skipped = [];
  let elementCount = 0;
  for (const segment of parsed.segments) {
    for (const [index, element] of segment.elements.entries()) {
      const text = command.slice(element.start, element.end);
      if (!text.trim()) continue;
      elementCount++;
      if (!/^\s*(?:SF_TARGET_ORG=(?:'[^']*'|"[^"]*"|\S+)\s+)?(?:sf|'sf'|"sf")(?=\s|$)/.test(text)) continue;
      /** @type {RewriteResult} */
      let result;
      try { result = rewriteElement(text, index < segment.elements.length - 1, index > 0, command, table); }
      catch (error) { result = skip(error.message); }
      if (result.skip) skipped.push(result.skip);
      else replacements.push({ ...element, text: result.command, policyCall: result.policyCall, complete: result.complete });
    }
  }
  if (!replacements.length) return skip(skipped[0] ?? "not a plain sf invocation (paths, env prefixes and sfdx are unsupported)");
  let output = command;
  for (const { start, end, text } of replacements.toReversed()) output = output.slice(0, start) + text + output.slice(end);
  return { command: output, reason: replacements.length > 1 ? `sfd: rewrote ${replacements.length} calls; warm daemon` : "sfd: warm daemon", rewritten: replacements.length, complete: replacements.length === elementCount && replacements.every(item => item.complete), skipped, policyCalls: replacements.map(r => r.policyCall) };
}
