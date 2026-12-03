import { createApp } from './app';
import { runMigrations } from '@homedash/server-schema/migrate';
import { ValkeyCacheClient, PostgresIdentityRepository } from '@homedash/server-runtime';
import { loadServerConfig } from './config';
import { createRequestHandler } from './request-handler';

const config = loadServerConfig();
let migrationsReady = config.nodeEnv !== 'production';
const identityRepository = new PostgresIdentityRepository(config.databaseUrl);
const app = createApp({
  jwtSecret: config.jwtSecret,
  authCache: new ValkeyCacheClient(config.valkeyUrl),
  identityRepository,
  bootstrapSecret: config.bootstrapSecret,
  rpName: config.webauthn.rpName,
  webauthnOrigin: config.webauthn.origin,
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
  fetch: createRequestHandler(app),
};
