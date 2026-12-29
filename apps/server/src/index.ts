import { createRelayServer } from "./app.js";
import { parsePort } from "./env.js";

async function main(): Promise<void> {
  const port = parsePort(process.env.PORT, 3000);
  const host = process.env.HOST?.trim() || "0.0.0.0";

  const relay = await createRelayServer({ port, host });
  console.log(`shae-speaks server listening on http://${host}:${relay.port}`);

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    console.log(`Received ${signal}, shutting down...`);
    relay
      .close()
      .then(() => {
        process.exit(0);
      })
      .catch((err) => {
        console.error("Error during shutdown:", err);
        process.exit(1);
      });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
