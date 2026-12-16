# @botlake/extension-lease

Limit concurrent use of a shared resource by giving it a fixed number of slots. Install `@botlake/extension-lease` and its Core and Identity peers in the lake’s [configuration package](../../docs/usage.md#packages-and-extension-selection). Select Identity and configure the resources in `.botlake/lake.ts`:

```ts
import { createLake } from "@botlake/core";
import identity from "@botlake/extension-identity";
import { leases } from "@botlake/extension-lease";

export const lake = createLake({
  extensions: [identity, leases({ preview: { description: "Preview devices", slots: 2 } })],
});
```

Names must be nonempty without leading or trailing whitespace, descriptions must contain text, and slot counts must be positive integers. Installing or importing the package does not activate it.

```sh
bl lease list
bl lease claim preview "verify device layout, task 123-task-id"
bl lease check preview --token TOKEN
bl lease release preview "verified" --token TOKEN
```

A claim returns a zero-based slot and a token. Claiming again as the same identity returns the same claim, even if the resource is full. Otherwise a full resource refuses the claim and reports who holds its slots. Scripts should check their token before each step and stop when `held` is false. Only the owning identity can release its claim; passing the token prevents an old script from releasing a newer claim by that identity.

Claims do not expire. A reported native session end frees that session’s claims. Use `bl lease show NAME` to see the current holders and recent history. Coordinators can force a release with `bl lease terminate NAME --slot N --reason REASON` (omit `--slot` for a one-slot resource), or with `bl lease terminate --agent IDENTITY --reason REASON`. Terminating a claim does not stop the holder’s process.
