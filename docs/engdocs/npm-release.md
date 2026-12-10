# npm publishing

Pushing an `npm-vVERSION` tag on `main` publishes the public `@botlake/*` packages through [`publish.yml`](../../.github/workflows/publish.yml). There is no npm token and no approval step: npm trusts that workflow in this repository, running in the `npm` GitHub environment, which only `npm-v*` tags can use. The `runtime-release` workflow prepares and checks the release, then pushes the tag.

## Trust the workflow

Each package needs this once, from an npm account with 2FA and npm 11.15 or later. At the first prompt, choose to skip 2FA for five minutes.

```sh
npm login
bun -e 'import { publicNames } from "./scripts/release/packages.ts"; console.log((await publicNames(".")).join("\n"))' |
  while read -r package; do
    npm trust github "$package" --repo codethread/botlake --file publish.yml --env npm --allow-publish --yes </dev/tty
    sleep 2
  done
```

**Release within two days.** Trust that has not published by then expires; `npm trust list PACKAGE` shows its ID, and `npm trust revoke PACKAGE --id ID` removes it so you can add it again.

## Add a package

npm can only trust a workflow for a package that exists. Add it to [`packages.ts`](../../scripts/release/packages.ts), publish a `0.0.0` placeholder by hand with `npm publish --access public`, then trust the workflow as above.

## Recover a failed publish

- **npm or GitHub failed:** run `gh run rerun ID --failed`. Versions already on npm are skipped.
- **The tagged code is wrong:** release the next version. Never move or reuse a tag.
