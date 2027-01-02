// Inside the container: the private socket leads to the Dashboard on its own loopback.
const net = require("node:net");
process.umask(0o177);
net.createServer(client => {
  const app = net.connect({ port: 20128, host: "127.0.0.1" });
  client.on("error", () => app.destroy());
  app.on("error", () => client.destroy());
  client.on("close", () => app.destroy());
  app.on("close", () => client.destroy());
  client.pipe(app).pipe(client);
}).listen("/relay/http.sock");
