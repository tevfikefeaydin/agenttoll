import { readFileSync } from "node:fs";
import path from "node:path";

// Operator attribution is private deployment data. Reports may also pass
// additional test wallets explicitly via --exclude-operator.
const directory = process.env.AGENTTOLL_STATS_DIR;
function readOperators(): string[] {
  if (!directory) return [];
  const entries: unknown = JSON.parse(readFileSync(path.join(directory, "operators.json"), "utf8"));
  if (!Array.isArray(entries) || entries.length > 128 ||
      !entries.every(item => typeof item === "string" && /^0x[a-f0-9]{40}$/i.test(item))) {
    throw new Error("Invalid private operator list");
  }
  return entries.map(item => item.toLowerCase());
}
export const KNOWN_OPERATOR_WALLETS: ReadonlySet<string> = new Set(readOperators());
