// One fresh process of a persistent host (Pi or Paseo): import a plugin, register it against a
// stub host, then send it events. Prints one JSON line. Imports nothing itself, so the plugin
// pays for every module it loads and none of them arrive warm from the probe.
//
// Usage: bun probe.ts MODULE KIND [CONFIG_JSON]
//   KIND pi-identity|pi-mail|paseo-identity|paseo-mail: no peer. Times import to registration, and
//     the mean of 50 calls of an event the plugin ignores once warm. No lake is touched.
//   KIND active-<KIND>: CONFIG_JSON names a disposable lake and a session. Setup (registering the
//     plugin, opening the session, seeding mail) is outside the timed interval, which is the one
//     operation the plugin exists for: Pi session start or tool result, Paseo lookup or idle wake.
const [modulePath = "", kind = "", configText] = Bun.argv.slice(2);

type Handler = (...args: unknown[]) => unknown;
const registered: string[] = [];
const handlers = new Map<string, Handler>();
const register = (name: string, handler: Handler) => {
  registered.push(name);
  handlers.set(name, handler);
};
const piHost = { on: register };
const paseoHost = {
  handle: (definition: { name: string }, handler: Handler) => {
    register(`handle:${definition.name}`, handler);
  },
  addHook: (name: string, handler: Handler) => {
    register(`hook:${name}`, handler);
    return () => {};
  },
};

interface Config {
  cwd: string;
  provider: string;
  sessionId: string;
  /** The identity the lake registered for the session. */
  identity: string;
  subject: string;
  sendCommand: string[];
}
function isConfig(value: unknown): value is Config {
  return (
    typeof value === "object" &&
    value !== null &&
    "cwd" in value &&
    typeof value.cwd === "string" &&
    "provider" in value &&
    typeof value.provider === "string" &&
    "sessionId" in value &&
    typeof value.sessionId === "string" &&
    "identity" in value &&
    typeof value.identity === "string" &&
    "subject" in value &&
    typeof value.subject === "string" &&
    "sendCommand" in value &&
    Array.isArray(value.sendCommand)
  );
}
const config = (): Config => {
  if (configText === undefined) throw new Error(`${kind} needs a config`);
  const parsed: unknown = JSON.parse(configText);
  if (!isConfig(parsed)) throw new TypeError(`${kind} config is malformed: ${configText}`);
  return parsed;
};

async function seed(command: string[]) {
  const child = Bun.spawn(command, { stdout: "ignore", stderr: "inherit" });
  if ((await child.exited) !== 0) throw new Error(`${command.join(" ")} failed`);
}

const pi = (current: Config) => ({
  cwd: current.cwd,
  mode: "print",
  isIdle: () => true,
  ui: { notify: () => {} },
  sessionManager: {
    getSessionId: () => current.sessionId,
    getSessionFile: () => null,
    getEntries: () => [],
  },
});

// The event each plugin ignores without touching a lake, a session or the network.
const ignored: Record<string, { host: object; event: string; args: unknown[] }> = {
  "pi-identity": { host: piHost, event: "message_end", args: [{ message: null }, {}] },
  "pi-mail": {
    host: piHost,
    event: "tool_result",
    args: [{ content: [] }, { sessionManager: { getSessionId: () => "probe" } }],
  },
  "paseo-identity": {
    host: paseoHost,
    event: "handle:identity.lookup",
    args: [
      { agentId: "probe" },
      {
        paseo: {
          agents: { ref: () => ({ refresh: async () => ({ agent: { persistence: null } }) }) },
        },
      },
    ],
  },
  "paseo-mail": {
    host: paseoHost,
    event: "hook:agent.turn.before",
    args: [{ agent: { id: "probe" } }, {}],
  },
};

async function load(host: object): Promise<() => void> {
  const loaded: unknown = await import(modulePath);
  if (typeof loaded !== "object" || loaded === null || !("default" in loaded))
    throw new Error(`${modulePath} has no default export`);
  const { default: contribute } = loaded;
  if (typeof contribute !== "function")
    throw new TypeError(`${modulePath} default is not a function`);
  const disposer: unknown = Reflect.apply(contribute, undefined, [host]);
  return () => {
    if (typeof disposer === "function") Reflect.apply(disposer, undefined, []);
  };
}

const handlerFor = (event: string): Handler => {
  const handler = handlers.get(event);
  if (handler === undefined)
    throw new Error(`${kind} did not register ${event}; registered ${registered.join(",")}`);
  return handler;
};

async function noPeer() {
  const probe = ignored[kind];
  if (probe === undefined) throw new Error(`unknown probe kind ${kind}`);
  const started = performance.now();
  await load(probe.host);
  const registrationMs = performance.now() - started;
  const handler = handlerFor(probe.event);
  const dispatch = () => handler(...probe.args);
  // The first event may still compile or load lazily; it is not warm.
  const reply = (await dispatch()) ?? null;
  const warmStart = performance.now();
  for (let call = 0; call < 50; call++) await dispatch();
  const warmDispatchMs = (performance.now() - warmStart) / 50;
  emit({
    registrationMs,
    warmDispatchMs,
    registered: registered.toSorted().join(","),
    reply: JSON.stringify(reply),
  });
}

async function active() {
  const current = config();
  let output: string;
  let activeMs: number;
  if (kind === "active-pi-identity") {
    await load(piHost);
    const started = performance.now();
    await handlerFor("session_start")({ reason: "new" }, pi(current));
    activeMs = performance.now() - started;
    output = "session registered";
  } else if (kind === "active-pi-mail") {
    await load(piHost);
    await handlerFor("session_start")({}, pi(current));
    await seed(current.sendCommand);
    const started = performance.now();
    const reply = await handlerFor("tool_result")(
      { content: [{ type: "text", text: "ok" }] },
      pi(current),
    );
    activeMs = performance.now() - started;
    if (!JSON.stringify(reply).includes(current.subject))
      throw new Error(`no notice: ${JSON.stringify(reply)}`);
    output = "notice appended";
  } else if (kind === "active-paseo-identity") {
    await load(paseoHost);
    const agent = {
      refresh: async () => ({
        agent: {
          cwd: current.cwd,
          persistence: { provider: current.provider, sessionId: current.sessionId },
        },
      }),
    };
    const started = performance.now();
    const reply = await handlerFor("handle:identity.lookup")(
      { agentId: "probe" },
      { paseo: { agents: { ref: () => agent } } },
    );
    activeMs = performance.now() - started;
    output = JSON.stringify(reply);
    if (output !== JSON.stringify({ status: "registered", identity: current.identity }))
      throw new Error(`wrong lookup: ${output}`);
  } else if (kind === "active-paseo-mail") {
    const dispose = await load(paseoHost);
    await seed(current.sendCommand);
    const delivered = Promise.withResolvers<string>();
    const agent = {
      refresh: async () => ({
        agent: {
          status: "idle",
          activeTurn: null,
          pendingPermissions: [],
          archivedAt: null,
          cwd: current.cwd,
          persistence: { provider: current.provider, sessionId: current.sessionId },
        },
      }),
      send: async (message: string) => {
        delivered.resolve(message);
      },
    };
    const context = { paseo: { agents: { ref: () => agent } } };
    const turn = {
      agent: { id: "probe", background: false, parentAgentId: null },
      outcome: { kind: "completed" },
    };
    const started = performance.now();
    await handlerFor("hook:agent.turn.after")(turn, context);
    const message = await delivered.promise;
    activeMs = performance.now() - started;
    if (!message.includes(current.subject)) throw new Error(`no notice: ${message}`);
    dispose();
    output = "notice sent";
  } else throw new Error(`unknown probe kind ${kind}`);
  emit({ activeMs, output });
}

// Hosts stay loaded in life; here an unfinished watcher or socket must not hold the sample open.
function emit(value: object): void {
  process.stdout.write(`${JSON.stringify(value)}\n`, () => {
    process.exit(0);
  });
}

if (kind.startsWith("active-")) await active();
else await noPeer();
