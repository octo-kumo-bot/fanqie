import { mkdirSync } from "node:fs";
import { loadConfig } from "./config";
import { LibraryDb } from "./db";
import { EventHub } from "./events";
import { startHttpServer } from "./http/server";
import { LibraryService } from "./library";
import { FanqieAppClient } from "./upstream/app/client";
import { FanqieClient } from "./upstream/fanqie";
import { errorMessage } from "./util";

async function main(): Promise<void> {
  const config = loadConfig();
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });

  const db = new LibraryDb(config.dbPath);
  const hub = new EventHub();
  const client = new FanqieClient({ config });
  const appClient = new FanqieAppClient({ config });
  const service = new LibraryService({ config, db, client, appClient, hub });

  service.start();
  const server = startHttpServer(service, config);
  console.log(
    `[startup] fanqie-library ${config.version} listening on ${server.url} (db=${config.dbPath}, web-api=${config.minRequestIntervalMs}ms±${config.requestJitterMs}ms, app-gateway=${config.appMinRequestIntervalMs}ms±${config.appRequestJitterMs}ms)`,
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      console.error(`[shutdown] received ${signal} again; exiting now`);
      process.exit(1);
    }
    shuttingDown = true;
    console.log(`[shutdown] received ${signal}`);
    try {
      await server.stop();
    } catch (error) {
      console.error(`[shutdown] server stop error: ${errorMessage(error)}`);
    }
    try {
      await service.stop();
    } catch (error) {
      console.error(`[shutdown] service stop error: ${errorMessage(error)}`);
    }
    try {
      db.resetDownloadingOnStartup(Date.now());
      db.close();
    } catch (error) {
      console.error(`[shutdown] database close error: ${errorMessage(error)}`);
    }
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error) => {
  console.error(`[fatal] ${errorMessage(error)}`);
  process.exit(1);
});
