import { sameName } from "./target.mjs";

/** @param {string} expression */
export function formulaTokens(expression) {
  const tokens = /\/\*[\s\S]*?(?:\*\/|$)|"(?:\\[\s\S]|[^"\\])*"|\x27(?:\\[\s\S]|[^\x27\\])*\x27|[a-z_]\w*(?:\s*\.\s*[a-z_]\w*)*/gi;
  return [...expression.matchAll(tokens)].map(match => match[0])
    .filter(token => /^[a-z_]/i.test(token)).map(token => token.replace(/\s+/g, ""));
}

/** @param {string} expression @param {string} field @param {string[]} [relationships] */
export function formulaReferences(expression, field, relationships = []) {
  return formulaTokens(expression).some(token =>
    sameName(token, field) || relationships.some(name => sameName(token, `${name}.${field}`)));
}

/** @param {string} body @param {string} field */
export function triggerAccess(body, field) {
  if (new RegExp(`\\.${field}\\b\\s*=(?!=)`, "i").test(body)) return "write";
  if (new RegExp(`\\b${field}\\b`, "i").test(body)) return "read";
  return undefined;
}
