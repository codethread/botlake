// Serve the bare repositories under ROOT over smart HTTP at http://127.0.0.1:PORT/<repo>.git,
// for rehearsing plugins-v tag installs against a disposable origin. Wraps `git http-backend`.
// Usage: bun git-http.ts ROOT PORT
const [root = ".", port = "8765"] = Bun.argv.slice(2);

Bun.serve({
  hostname: "127.0.0.1",
  port: Number(port),
  async fetch(req) {
    const url = new URL(req.url);
    const backend = Bun.spawn(["git", "http-backend"], {
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers.get("content-type") ?? "",
        HTTP_CONTENT_ENCODING: req.headers.get("content-encoding") ?? "",
        GIT_PROTOCOL: req.headers.get("git-protocol") ?? "",
      },
      stdin: req.method === "POST" ? new Uint8Array(await req.arrayBuffer()) : "ignore",
      stdout: "pipe",
    });
    // CGI output: header lines, a blank line, then the body.
    const output = Buffer.from(await new Response(backend.stdout).arrayBuffer());
    const split = output.indexOf("\r\n\r\n");
    const headers = new Headers();
    let status = 200;
    for (const line of output.subarray(0, split).toString().split("\r\n")) {
      const colon = line.indexOf(":");
      const name = line.slice(0, colon);
      const value = line.slice(colon + 1).trim();
      if (name.toLowerCase() === "status") status = Number(value.slice(0, 3));
      else headers.set(name, value);
    }
    return new Response(output.subarray(split + 4), { status, headers });
  },
});
