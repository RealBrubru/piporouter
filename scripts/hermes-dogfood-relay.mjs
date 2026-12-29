import { connect, createServer } from "node:net";
import { join } from "node:path";

/** TLS remains end to end over the two fixed host relay sockets. */
export async function startDogfoodEgress(state) {
  const sockets = [["127.0.0.1", "egress.sock"], ["127.0.0.2", "openrouter-egress.sock"]];
  return Promise.all(sockets.map(async ([host, file]) => {
    const server = createServer(socket => {
      const upstream = connect(join(state, file));
      for (const endpoint of [socket, upstream]) endpoint.on("error", () => { socket.destroy(); upstream.destroy(); });
      socket.pipe(upstream).pipe(socket);
    });
    await new Promise((resolve, reject) => server.once("error", reject).listen(443, host, resolve));
    return server;
  }));
}
