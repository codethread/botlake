import { createLake } from "@botlake/core";
import batteriesExtension from "@botlake/extension-batteries";
import { mail, references, ui } from "@botlake/extension-ct-config";
import identityExtension from "@botlake/extension-identity";

export const lake = createLake({
  name: "botlake",
  extensions: [batteriesExtension, identityExtension, references, mail, ui],
});
