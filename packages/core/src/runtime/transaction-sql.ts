import { Fault } from "../core/json.ts";

// Comments and quoted tokens can contain semicolons. SQLite line comments end only at LF.
const tokens =
  /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|('(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|[a-zA-Z_][\w$]*|;|[^\s\uFEFF])/gu;
const transactionControl = new Set(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"]);

/** SQLite's `readonly` allows transaction control. Check only the statements Bun will execute. */
export function refuseTransactionControl(sql: string, mode: "statement" | "script"): void {
  let atStart = true;
  let create = false;
  let trigger = false;
  for (const [, raw] of sql.matchAll(tokens)) {
    // Comment.
    if (raw === undefined) continue;
    const token = raw.toUpperCase();
    if (token === ";") {
      atStart = true;
      create = false;
    } else if (atStart) {
      if (mode === "statement" && !transactionControl.has(token)) return;
      // CREATE TRIGGER ... BEGIN ... ; END; contains an END that is not a transaction command.
      if (trigger && token === "END") trigger = false;
      else if (transactionControl.has(token))
        throw new Fault("transaction", "Transaction control is not allowed in callback SQL");
      create = token === "CREATE";
      atStart = false;
    } else if (create && token !== "TEMP" && token !== "TEMPORARY") {
      trigger = token === "TRIGGER";
      create = false;
    }
  }
}
