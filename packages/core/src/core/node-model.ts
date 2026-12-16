/**
 * Stored format of note records: a closed node with these attributes and a `notes` edge to what it
 * annotates. Core keeps them immutable; Diary entries and Chat messages use this format.
 */
export const noteAttributes = {
  /** Immutable note body. */
  text: "note/text",
  /** ISO timestamp from the lake clock when the note was written. */
  at: "note/at",
} as const;

export const noteRelations = {
  /** Note record to the graph node it annotates. */
  notes: "notes",
} as const;

/** Optional constraints owned by generic dependency edges. */
export const dependencyAttributes = {
  /** Accepted source projection kinds for an observed prerequisite. */
  referenceKinds: "dependency/reference-kinds",
} as const;
