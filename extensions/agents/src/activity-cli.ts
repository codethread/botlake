export const activityEventKinds = [
  "session-started",
  "session-ended",
  "turn-started",
  "turn-ended",
  "tool-started",
  "tool-ended",
  "message",
] as const;
export const activityOutcomes = ["completed", "failed", "cancelled"] as const;

/** Parsed Activity requests passed to the Agents service. */
export type ActivityRead =
  | ({ operation: "list"; id?: string | undefined; after: number; limit: number } & ActivityFilters)
  | ({
      operation: "search";
      id?: string | undefined;
      query: string;
      after: number;
      limit: number;
    } & ActivityFilters)
  | {
      operation: "peek";
      id: string;
      limit: number;
      showEvents?: boolean | undefined;
      showStream?: boolean | undefined;
    }
  | {
      operation: "show";
      event: number;
      around: number;
      offset: number;
      maxBytes?: number | undefined;
    }
  | ({ operation: "totals"; after: number; limit: number } & ActivityFilters & {
        tool?: string | undefined;
        model?: string | undefined;
        outcome?: (typeof activityOutcomes)[number] | undefined;
        kind?: (typeof activityEventKinds)[number] | undefined;
        identity?: string | undefined;
        provider?: string | undefined;
        seat?: string | undefined;
        repo?: string | undefined;
      })
  | { operation: "status" }
  | { operation: "redact"; events: number[] };

interface ActivityFilters {
  run?: string | undefined;
  task?: string | undefined;
  since?: number | undefined;
  until?: number | undefined;
  field?: "input" | "output" | "error" | "message" | undefined;
}
