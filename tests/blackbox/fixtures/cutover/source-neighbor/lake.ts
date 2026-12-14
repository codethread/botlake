import { createLake } from "@botlake/core";
import { mail, references, ui, work } from "@botlake/extension-ct-config";
import identityExtension from "@botlake/extension-identity";

export const lake = createLake({
  name: "botlake",
  extensions: [identityExtension, references, work, mail, ui],
});
