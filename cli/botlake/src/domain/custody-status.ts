/** Public custody facts only. Never include the launch specification or process output. */
export interface ActiveProcess {
  readonly owner: string;
  readonly key: string;
  readonly handle: string;
}

export interface CustodySnapshot {
  readonly activeProcesses: Readonly<Record<string, readonly ActiveProcess[]>>;
  readonly custodyFaults: Readonly<Record<string, string>>;
}
