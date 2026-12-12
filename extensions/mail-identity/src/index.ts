import { Fault, q, type Context, type Extension, type Graph, type Node } from "@botlake/core";
import { identityAttributes, resolveIdentity } from "@botlake/extension-identity";
import { mailAttributes as a, mailPredicate, mailRelations as r } from "@botlake/extension-mail";

const authority = Symbol("mail-identity");
const sides = [
  [a.from, r.sentBy],
  [a.to, r.sentTo],
] as const;

/** The node an address should link to, and the nodes a message links now. */
interface Links {
  target(name: string): string | undefined;
  linked(mail: string, relation: string): readonly string[];
}

/** Explicit identity composition; mail remains usable with opaque unregistered names. */
export function mailIdentity(): Extension {
  return {
    name: "mail-identity",
    source: import.meta.url,
    requires: ["mail", "identity"],
    activate(ctx) {
      ctx.graph.protect((changes, token) => {
        if (token === authority) return;
        for (const change of changes)
          if (
            change.kind === "edge" &&
            [change.before?.relation, change.after?.relation].some(
              (relation) => relation === r.sentBy || relation === r.sentTo,
            )
          )
            throw new Fault("mail-identity", "Mail attribution edges require Mail Identity");
      });
      for (const [name, relation] of [
        ["mail-received-by-node", r.sentTo],
        ["mail-sent-by-node", r.sentBy],
      ] as const)
        ctx.registerQuery(name, {
          description: "Mail linked to a registered identity node",
          params: ["identityNode"],
          where: q.and(mailPredicate, q.edgeOut(relation, q.eq("id", q.param("identityNode")))),
        });
      ctx.subscribe((event) => {
        for (const change of event.changes) {
          if (change.kind !== "node" || change.after === null || change.before !== null) continue;
          const node = change.after;
          if (node.attributes[a.message] === true) link(ctx, node);
          const name = node.attributes[identityAttributes.id];
          if (typeof name === "string") {
            for (const mail of ctx.graph.all({
              where: q.and(
                mailPredicate,
                q.or(q.eq(q.attr(a.from), name), q.eq(q.attr(a.to), name)),
              ),
            }))
              link(ctx, mail);
          }
        }
      });
      ctx.resource({
        start() {
          reconcile(ctx);
        },
        stop() {},
      });
    },
  };
}

function link(ctx: Context, mail: Node): void {
  ctx.graph.atomic(() => {
    write(ctx, mail, differences(mail, liveLinks(ctx.graph)));
  }, authority);
}

/**
 * Repairs all mail from one read of the graph, writing only where a message differs. The snapshot
 * holds because startup is synchronous and after-commit listeners run later.
 */
function reconcile(ctx: Context): void {
  const messages = ctx.graph.all({ where: mailPredicate });
  if (messages.length === 0) return;
  const links = snapshotLinks(ctx.graph);
  for (const mail of messages) {
    const repairs = differences(mail, links);
    if (repairs.length === 0) continue;
    ctx.graph.atomic(() => {
      write(ctx, mail, repairs);
    }, authority);
  }
}

function liveLinks(graph: Graph): Links {
  return {
    target: (name) => resolveIdentity(graph, name)?.id,
    linked: (mail, relation) =>
      graph.edges(mail, relation).flatMap((edge) => (edge.from_id === mail ? [edge.to_id] : [])),
  };
}

function snapshotLinks(graph: Graph): Links {
  const targets = new Map<string, string>();
  for (const node of graph.all({ where: q.exists(q.attr(identityAttributes.id)) })) {
    const name = node.attributes[identityAttributes.id];
    // The first node in graph order owns a duplicated name, as in `resolveIdentity`.
    if (typeof name === "string" && !targets.has(name)) targets.set(name, node.id);
  }
  const outgoing = new Map<string, Map<string, string[]>>();
  for (const [, relation] of sides) {
    const byMail = new Map<string, string[]>();
    for (const edge of graph.edges(undefined, relation)) {
      const linked = byMail.get(edge.from_id);
      if (linked === undefined) byMail.set(edge.from_id, [edge.to_id]);
      else linked.push(edge.to_id);
    }
    outgoing.set(relation, byMail);
  }
  return {
    target: (name) => targets.get(name),
    linked: (mail, relation) => outgoing.get(relation)?.get(mail) ?? [],
  };
}

function differences(mail: Node, links: Links) {
  return sides.flatMap(([key, relation]) => {
    const name = mail.attributes[key];
    if (typeof name !== "string") return [];
    const target = links.target(name);
    const linked = links.linked(mail.id, relation);
    const stale = linked.filter((id) => id !== target);
    const missing = target !== undefined && !linked.includes(target) ? target : undefined;
    return stale.length > 0 || missing !== undefined ? [{ relation, stale, missing }] : [];
  });
}

function write(ctx: Context, mail: Node, repairs: ReturnType<typeof differences>): void {
  for (const { relation, stale, missing } of repairs) {
    for (const id of stale) ctx.graph.disconnect(mail.id, id, relation);
    if (missing !== undefined) ctx.graph.connect(mail.id, missing, relation);
  }
}

export default mailIdentity();
