import { createApp } from './app';
import { runMigrations } from '@homedash/server-schema/migrate';
import { loadServerConfig } from './config';

const config = loadServerConfig();
let migrationsReady = config.nodeEnv !== 'production';
const app = createApp({
  jwtSecret: config.jwtSecret,
  rpId: config.webauthn.rpId,
  corsOrigins: config.corsOrigins,
  isReady: () => migrationsReady,
});
const port = config.port;
const databaseUrl = config.databaseUrl;

if (config.nodeEnv === 'production') {
  console.log('[Family OS] Running database schema migrations and RLS policies...');
  await runMigrations(databaseUrl);
  migrationsReady = true;
  console.log('[Family OS] Database migrations applied successfully.');
}

console.log(`[Family OS] Backend API server running on port ${port}`);

export default {
  port,
  fetch: app.fetch,
};
