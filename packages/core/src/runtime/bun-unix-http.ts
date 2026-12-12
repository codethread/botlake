// Bun 1.4.5 supports idleTimeout on Unix HTTP listeners, but its types omit it.
// The typed request timeout does not survive a streamed response. The quiet unary
// and stream contracts cover this gap. Delete this module when Bun types the option.

type Fetch = NonNullable<Bun.Serve.FetchOrRoutes<undefined, never>["fetch"]>;

export function listenUnix(unix: string, handler: Fetch): Bun.Server<undefined>;
export function listenUnix<Data>(
  unix: string,
  handler: Bun.SocketHandler<Data>,
): Bun.UnixSocketListener<Data>;
export function listenUnix<Data>(unix: string, handler: Fetch | Bun.SocketHandler<Data>) {
  // The pool carries wire v1 as raw newline-delimited messages, not HTTP.
  if (typeof handler !== "function") return Bun.listen({ unix, socket: handler });
  return listenHttp({ unix, fetch: handler });
}

function listenHttp(options: Bun.Serve.Options<undefined>) {
  Object.assign(options, {
    idleTimeout: 0,
  } satisfies Pick<Bun.Serve.HostnamePortServeOptions<undefined>, "idleTimeout">);
  return Bun.serve(options);
}
