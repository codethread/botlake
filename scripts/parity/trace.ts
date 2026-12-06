import { z } from "zod";

import type { system } from "../../tests/blackbox/fixtures/system.ts";

export type Host = Awaited<ReturnType<typeof system>>;
export const tape = z.array(
  z.strictObject({ case: z.string(), observation: z.record(z.string(), z.json()) }),
);
export type Tape = z.infer<typeof tape>;

/** An interner per fixture, never per frame: a replacement lake must not receive its old PID. */
export class Trace {
  readonly records: Tape = [];
  readonly #names = new Map<string, Map<string, string>>();
  constructor(
    private readonly root: string,
    private readonly build: string,
  ) {}

  #intern(kind: string, value: string): string {
    let names = this.#names.get(kind);
    if (names === undefined) this.#names.set(kind, (names = new Map<string, string>()));
    let tag = names.get(value);
    if (tag === undefined) {
      tag = kind === "pid" ? String(names.size + 1) : `@parity:${kind}-${names.size + 1}`;
      names.set(value, tag);
    }
    return tag;
  }

  paths(value: string): string {
    if (value.includes("@parity:")) throw new Error("Fixture data contains a reserved parity tag");
    return value.replaceAll(this.root, "@parity:root");
  }

  /** Only for supervisor metadata, never an opaque forwarded value or command output. */
  control(value: string): string {
    return this.paths(value)
      .replaceAll(
        /("(?:supervisorBuildId|cli_build_id)"\s*:\s*")([^"\\]+)(")/gu,
        (_all, prefix: string, id: string, quote: string) =>
          prefix + (id === this.build ? "@parity:build" : id) + quote,
      )
      .replaceAll(
        /("pid"\s*:\s*)([1-9]\d*)(?=\s*[,}])/gu,
        (_all, prefix: string, id: string) => prefix + this.#intern("pid", id),
      )
      .replaceAll(
        /("lakePids"\s*:\s*\{)([^{}]*)(\})/gu,
        (_all, prefix: string, entries: string, suffix: string) =>
          prefix +
          entries.replaceAll(
            /(:\s*)([1-9]\d*)(?=\s*(?:,|$))/gu,
            (_match, colon: string, id: string) => colon + this.#intern("pid", id),
          ) +
          suffix,
      )
      .replaceAll(/process-[a-f0-9]{32}\b/gu, (id) => this.#intern("handle", id))
      .replaceAll(/(?<=\/processes\/)[a-f0-9]{64}(?=\/)/gu, (hash) =>
        this.#intern("workspace-hash", hash),
      )
      .replaceAll(
        /("(?:generation|invocation_id)"\s*:\s*")([a-f0-9]{32})(")/gu,
        (_all, prefix: string, id: string, quote: string) =>
          prefix + this.#intern("id", id) + quote,
      );
  }

  #normalize(value: z.core.util.JSONType, key: string): z.core.util.JSONType {
    if (typeof value === "string") {
      if ((key === "generation" || key === "invocation_id") && /^[a-f0-9]{32}$/u.test(value))
        return this.#intern("id", value);
      return this.control(value);
    }
    if (Array.isArray(value)) return value.map((item) => this.#normalize(item, ""));
    if (value !== null && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [this.paths(k), this.#normalize(v, k)]),
      );
    if (key === "pid" && typeof value === "number" && Number.isSafeInteger(value) && value > 0)
      return Number(this.#intern("pid", String(value)));
    return value;
  }

  add(name: string, observation: object): void {
    if (
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(name) ||
      this.records.some((record) => record.case === name)
    )
      throw new Error(`Invalid or duplicate parity case: ${name}`);
    this.records.push({
      case: name,
      observation: z.record(z.string(), z.json()).parse(observation),
    });
  }

  /** Mark explicit, protocol-owned regions of a mixed transcript as carrying process coordinates. */
  coordinates(fields: object) {
    const parsed = z.record(z.string(), z.json()).parse(fields);
    return Object.fromEntries(
      Object.entries(parsed).map(([key, value]) => [key, this.#normalize(value, key)]),
    );
  }
}
