import { cases } from "./cases.ts";

for (const [name, run] of Object.entries(cases)) {
  const timer = setTimeout(() => {
    console.error(`Timed out: ${name}`);
    process.exit(1);
  }, 15_000);
  try {
    await run();
    console.log(`ok: ${name}`);
  } finally {
    clearTimeout(timer);
  }
}
