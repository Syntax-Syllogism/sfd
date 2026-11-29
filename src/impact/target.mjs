import { UsageError } from "../usage-error.mjs";

const TARGET = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?$/i;
/** @param {unknown} target */
export function parseTarget(target) {
  if (typeof target !== "string" || !TARGET.test(target)) throw new UsageError("impact needs a target in the form Object or Object.Field.");
  const [object, field] = target.split(".");
  return { object, field };
}

/** @param {unknown} value @returns {value is import("./model.js").Dml} */
export function isDml(value) {
  return value === "insert" || value === "update" || value === "delete";
}

/** @param {string} id */
export function to18(id) {
  if (id.length !== 15) return id;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ012345";
  let suffix = "";
  for (let i = 0; i < 15; i += 5) {
    let mask = 0;
    for (let j = 0; j < 5; j++) if (/[A-Z]/.test(id[i + j])) mask |= 1 << j;
    suffix += alphabet[mask];
  }
  return id + suffix;
}

/** @param {string | null | undefined} left @param {string | null | undefined} right */
export const sameName = (left, right) => typeof left === "string" && typeof right === "string" && left.toLowerCase() === right.toLowerCase();
