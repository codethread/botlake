import { capture as cli } from "./cli.ts";
import { capture as custody } from "./custody.ts";
import { capture as lifecycle } from "./lifecycle.ts";
import { capture as wire } from "./wire.ts";

export const scenarios = { wire, lifecycle, cli, custody };
