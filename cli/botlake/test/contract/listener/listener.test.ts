import { test } from "bun:test";

import { cases } from "./cases.ts";

for (const [name, run] of Object.entries(cases)) test(name, run, 15_000);
