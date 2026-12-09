# 2. Mail stores messages as graph nodes

Status: accepted 6 November 2026. Implemented in [Mail](../../../extensions/mail/README.md).

## Context

Mail first stored messages in dedicated SQLite tables. Waiting for mail through the existing `await` needs a named query, and named queries see only nodes, attributes and edges, so they could not observe that table. A graph version was built beside the table prototype and both were measured on the same load.

## Decision

Graph nodes and attributes are Mail's only storage. The table prototype was deleted, with no runtime flag and no compatibility layer. A reply points at its parent, so there is no thread entity; the model follows [Beads messaging](https://github.com/gastownhall/beads/blob/main/engdocs/messaging.md).

## Why

The graph trades performance for flexibility, and the trade was accepted on condition that day-to-day performance stayed reasonable at the expected volume.

| Option | Outcome |
| --- | --- |
| Graph nodes | Chosen. The existing `await` and queries work unchanged. Edges link mail to identities, so one query returns everything an identity received, and other consumers read the same model. |
| Keep the table and project it into the graph | Rejected. Every send and acknowledgement would have to update two representations atomically. |
| Extend named queries to read custom tables | Rejected. It widens Core's query infrastructure for one extension. |

The cost, measured locally with 20 identities and 2,000 messages of about 1 KiB (p95 milliseconds; lists return up to 20 rows):

| Storage                   | Send | Received list | Sent list | Read one | Logical MiB |
| ------------------------- | ---: | ------------: | --------: | -------: | ----------: |
| Removed table prototype   | 2.70 |          2.91 |      2.86 |     2.55 |        2.91 |
| Graph                     | 3.08 |          5.05 |      5.05 |     2.55 |       12.76 |
| Graph with identity links | 3.76 |          8.60 |      8.62 |     2.79 |       13.31 |

Timings include CLI startup and lake RPC. Interactive reads stayed under 10 ms p95, which was judged acceptable for the expected volume.

## Consequences

- The table's remaining case is efficiency at much larger volumes, plus simpler mail-specific indexing, retention and bulk operations. Revisit this decision if volume grows well past the measured size.
- Lists hydrate body attributes and read outgoing edges per row, and startup identity reconciliation scans existing mail.
- Larger histories, cold start and concurrent writes are unmeasured.
- `bun scripts/mail-graph/benchmark.ts` reruns the two graph modes only; the table figures cannot be reproduced.
