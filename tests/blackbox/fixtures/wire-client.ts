import { createConnection } from "node:net";

/** A test exchange that can stop after two frames or keep reading to EOF. */
export function connectWire(path: string, request: string) {
  const socket = createConnection({ path });
  socket.setEncoding("utf8");
  socket.setTimeout(12_000, () => {
    socket.destroy(new Error("Wire response timed out"));
  });
  const sent = Promise.withResolvers<void>();
  const first = Promise.withResolvers<string>();
  const end = Promise.withResolvers<string>();
  let text = "";
  socket.on("connect", () => {
    socket.write(request);
    sent.resolve();
  });
  socket.on("data", (chunk: string) => {
    text += chunk;
    const lines = text.split("\n").slice(0, -1);
    if (lines.length >= 2) first.resolve(lines.slice(0, 2).join("\n"));
  });
  socket.on("error", end.reject);
  socket.on("close", () => {
    sent.resolve();
    end.resolve(text);
  });
  return {
    socket,
    sent: sent.promise,
    get twoLines() {
      return Promise.race([first.promise, end.promise]);
    },
    finished: end.promise,
  };
}
