import { z } from 'zod';

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  DATABASE_URL: z.string().url().optional(),
  AUTH_DATABASE_URL: z.string().url().optional(),
  MIGRATION_DATABASE_URL: z.string().optional(),
  VALKEY_URL: z.string().url().optional(),
  MINIO_ENDPOINT: z.string().min(1).optional(),
  MINIO_PORT: z.coerce.number().int().min(1).max(65_535).default(9000),
  MINIO_USE_SSL: z.enum(['true', 'false']).default('false'),
  MINIO_ACCESS_KEY: z.string().min(1).optional(),
  MINIO_SECRET_KEY: z.string().min(1).optional(),
  MINIO_DEFAULT_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).default('homedash-assets'),
  JWT_SECRET: z.string().min(1).optional(),
  JWT_EXPIRES_IN: z.string().min(1).default('15m'),
  BOOTSTRAP_SECRET: z.preprocess(value => value === '' ? undefined : value, z.string().min(32).max(256).optional()),
  WEBAUTHN_RP_NAME: z.string().min(1).default('HomeDash Family OS'),
  WEBAUTHN_RP_ID: z.string().min(1).optional(),
  WEBAUTHN_ORIGIN: z.string().url().optional(),
  CORS_ORIGINS: z.string().default(''),
});

export interface ServerConfig {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  databaseUrl: string;
  authDatabaseUrl: string;
  valkeyUrl: string;
  minio: {
    endpoint: string;
    port: number;
    useSsl: boolean;
    accessKey: string;
    secretKey: string;
    bucket: string;
  };
  jwtSecret: string;
  jwtExpiresIn: string;
  bootstrapSecret?: string;
  webauthn: {
    rpName: string;
    rpId: string;
    origin: string;
  };
  corsOrigins: string[];
}

const unsafeValues = new Set([
  'thang_developer_rat_dep_trai!',
  'homedash_super_secret_jwt_key_at_least_32_bytes_long',
  'homedash_secret_password',
  'minioadmin',
  'minioadminpassword',
  'homedash_minio_admin',
  'homedash_minio_password',
]);

function required(name: string, value: string | undefined, nodeEnv: ServerConfig['nodeEnv']): string {
  if (!value) {
    throw new Error(`${name} is required for ${nodeEnv} server configuration.`);
  }
  return value;
}

function rejectUnsafe(name: string, value: string, nodeEnv: ServerConfig['nodeEnv']): void {
  if (nodeEnv === 'production' && unsafeValues.has(value)) {
    throw new Error(`${name} contains an unsafe default value and cannot be used in production.`);
  }
}

function parseOrigins(value: string, nodeEnv: ServerConfig['nodeEnv']): string[] {
  const origins = value
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  if (nodeEnv === 'production' && (origins.length === 0 || origins.includes('*'))) {
    throw new Error('CORS_ORIGINS must contain explicit origins in production.');
  }

  for (const origin of origins) {
    if (origin !== 'null') {
      const parsed = new URL(origin);
      if (!['http:', 'https:'].includes(parsed.protocol)) {
        throw new Error(`CORS_ORIGINS contains an unsupported origin: ${origin}`);
      }
    }
  }

  return origins;
}

function databaseLogin(name: string, value: string): string {
  try {
    const url = new URL(value);
    const username = decodeURIComponent(url.username);
    const database = decodeURIComponent(url.pathname.slice(1));
    decodeURIComponent(url.password);
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname || !username || !database || url.hash) {
      throw new Error();
    }
    return username;
  } catch {
    throw new Error(`${name} must be a PostgreSQL URL with an explicit host, login and database, without a fragment.`);
  }
}

export function loadServerConfig(environment: Record<string, string | undefined> = process.env): ServerConfig {
  const parsed = environmentSchema.safeParse(environment);
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    throw new Error(`Invalid server configuration: ${details}`);
  }

  const values = parsed.data;
  if (values.MIGRATION_DATABASE_URL !== undefined) {
    throw new Error('MIGRATION_DATABASE_URL must be supplied only to the separate migration process, never the server.');
  }
  const databaseUrl = required('DATABASE_URL', values.DATABASE_URL, values.NODE_ENV);
  const authDatabaseUrl = required('AUTH_DATABASE_URL', values.AUTH_DATABASE_URL, values.NODE_ENV);
  if (databaseLogin('DATABASE_URL', databaseUrl) === databaseLogin('AUTH_DATABASE_URL', authDatabaseUrl)) {
    throw new Error('DATABASE_URL and AUTH_DATABASE_URL must use distinct database logins.');
  }
  const valkeyUrl = required('VALKEY_URL', values.VALKEY_URL, values.NODE_ENV);
  const endpoint = required('MINIO_ENDPOINT', values.MINIO_ENDPOINT, values.NODE_ENV);
  const accessKey = required('MINIO_ACCESS_KEY', values.MINIO_ACCESS_KEY, values.NODE_ENV);
  const secretKey = required('MINIO_SECRET_KEY', values.MINIO_SECRET_KEY, values.NODE_ENV);
  const jwtSecret = required('JWT_SECRET', values.JWT_SECRET, values.NODE_ENV);
  const rpId = required('WEBAUTHN_RP_ID', values.WEBAUTHN_RP_ID, values.NODE_ENV);
  const origin = required('WEBAUTHN_ORIGIN', values.WEBAUTHN_ORIGIN, values.NODE_ENV);

  rejectUnsafe('DATABASE_URL', databaseUrl, values.NODE_ENV);
  rejectUnsafe('AUTH_DATABASE_URL', authDatabaseUrl, values.NODE_ENV);
  rejectUnsafe('MINIO_ACCESS_KEY', accessKey, values.NODE_ENV);
  rejectUnsafe('MINIO_SECRET_KEY', secretKey, values.NODE_ENV);
  rejectUnsafe('JWT_SECRET', jwtSecret, values.NODE_ENV);

  if (values.NODE_ENV === 'production' && jwtSecret.length < 32) {
    throw new Error('JWT_SECRET must be at least 32 characters in production.');
  }

  const webauthnOrigin = new URL(origin);
  if (webauthnOrigin.origin !== origin || (webauthnOrigin.hostname !== rpId && !webauthnOrigin.hostname.endsWith(`.${rpId}`)) ||
      (webauthnOrigin.protocol !== 'https:' && !(webauthnOrigin.protocol === 'http:' && webauthnOrigin.hostname === 'localhost'))) {
    throw new Error('WEBAUTHN_ORIGIN must be a secure canonical origin within WEBAUTHN_RP_ID.');
  }
  if (values.BOOTSTRAP_SECRET && values.BOOTSTRAP_SECRET === jwtSecret) {
    throw new Error('BOOTSTRAP_SECRET must be separate from JWT_SECRET.');
  }

  return {
    nodeEnv: values.NODE_ENV,
    port: values.PORT,
    databaseUrl,
    authDatabaseUrl,
    valkeyUrl,
    minio: {
      endpoint,
      port: values.MINIO_PORT,
      useSsl: values.MINIO_USE_SSL === 'true',
      accessKey,
      secretKey,
      bucket: values.MINIO_DEFAULT_BUCKET,
    },
    jwtSecret,
    jwtExpiresIn: values.JWT_EXPIRES_IN,
    bootstrapSecret: values.BOOTSTRAP_SECRET,
    webauthn: { rpName: values.WEBAUTHN_RP_NAME, rpId, origin },
    corsOrigins: parseOrigins(values.CORS_ORIGINS, values.NODE_ENV),
  };
}
