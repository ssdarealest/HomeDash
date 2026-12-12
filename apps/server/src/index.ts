import { createApp } from './app';
import postgres from 'postgres';
import { ValkeyCacheClient, PostgresIdentityRepository } from '@homedash/server-runtime';
import { loadServerConfig } from './config';
import { createRequestHandler } from './request-handler';
import { validateDatabaseConnections } from './database-startup';

const config = loadServerConfig();
const runtimePool = postgres(config.databaseUrl, { max: 10 });
const authPool = postgres(config.authDatabaseUrl, { max: 10 });
try {
  await validateDatabaseConnections(runtimePool, authPool);
} catch (error) {
  await Promise.allSettled([runtimePool.end(), authPool.end()]);
  throw error;
}
const identityRepository = new PostgresIdentityRepository(authPool);
const app = createApp({
  jwtSecret: config.jwtSecret,
  authCache: new ValkeyCacheClient(config.valkeyUrl),
  identityRepository,
  runtimeDatabase: runtimePool,
  bootstrapSecret: config.bootstrapSecret,
  rpName: config.webauthn.rpName,
  webauthnOrigin: config.webauthn.origin,
  rpId: config.webauthn.rpId,
  corsOrigins: config.corsOrigins,
  isReady: () => true,
});
const port = config.port;

console.log(`[Family OS] Backend API server running on port ${port}`);

export default {
  port,
  fetch: createRequestHandler(app),
};
