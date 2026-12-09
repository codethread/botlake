import { Layer } from "effect";

import { listenUnix } from "../../../src/adapters/listener.ts";
import { nodeHttpTransportLayer } from "../../../src/adapters/node-http-transport.ts";
import { standaloneLakeHostLayer } from "../../../src/adapters/standalone-lake-host.ts";
import { stderrLogging } from "../../../src/adapters/stderr-logging.ts";
import { supervisorLayer } from "../../../src/application/supervisor.ts";
import { Listener } from "../../../src/ports/listener.ts";
import { hostAdapters } from "../../fixtures/host-adapters.ts";
import { fixtureSupervisorFacts } from "../../fixtures/supervisor-facts.ts";

export function fixtureApplication<A>(home: string, overrides: Layer.Layer<A>) {
  const logging = stderrLogging();
  const listener = Layer.succeed(Listener, (path, handle, fail) =>
    listenUnix(path, handle, fail, 175),
  );
  const adapters = Layer.mergeAll(
    hostAdapters,
    fixtureSupervisorFacts,
    nodeHttpTransportLayer,
    logging.inspectionLayer,
    overrides,
  );
  const application = supervisorLayer.pipe(
    Layer.provide(standaloneLakeHostLayer(home)),
    Layer.provide(adapters),
  );
  return { application, listener, logging };
}
