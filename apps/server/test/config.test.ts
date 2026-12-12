import { describe, expect, it } from 'vitest';
import { loadServerConfig } from '../src/config';

const validEnvironment = {
  NODE_ENV: 'production',
  PORT: '3000',
  DATABASE_URL: 'postgres://app:strong-password@db:5432/homedash',
  AUTH_DATABASE_URL: 'postgres://auth:separate-password@db:5432/homedash',
  VALKEY_URL: 'redis://cache:6379',
  MINIO_ENDPOINT: 'minio',
  MINIO_PORT: '9000',
  MINIO_ACCESS_KEY: 'operator-access',
  MINIO_SECRET_KEY: 'operator-secret-that-is-long-enough',
  MINIO_DEFAULT_BUCKET: 'homedash-assets',
  JWT_SECRET: 'a-production-secret-that-is-at-least-32-bytes-long',
  WEBAUTHN_RP_ID: 'dash.example.test',
  WEBAUTHN_ORIGIN: 'https://dash.example.test',
  CORS_ORIGINS: 'https://dash.example.test',
};

describe('server configuration', () => {
  it('loads and normalizes a complete production environment', () => {
    const config = loadServerConfig(validEnvironment);

    expect(config).toMatchObject({
      nodeEnv: 'production',
      port: 3000,
      databaseUrl: validEnvironment.DATABASE_URL,
      authDatabaseUrl: validEnvironment.AUTH_DATABASE_URL,
      valkeyUrl: validEnvironment.VALKEY_URL,
      minio: {
        endpoint: 'minio',
        port: 9000,
        accessKey: 'operator-access',
        secretKey: 'operator-secret-that-is-long-enough',
        bucket: 'homedash-assets',
      },
      jwtSecret: validEnvironment.JWT_SECRET,
      jwtExpiresIn: '15m',
      webauthn: {
        rpId: 'dash.example.test',
        origin: 'https://dash.example.test',
      },
      corsOrigins: ['https://dash.example.test'],
    });
  });

  it('rejects missing production secrets instead of supplying defaults', () => {
    const environment: Record<string, string | undefined> = { ...validEnvironment };
    delete environment.JWT_SECRET;

    expect(() => loadServerConfig(environment)).toThrow(/JWT_SECRET/i);
  });

  it('rejects known development credentials in production', () => {
    expect(() =>
      loadServerConfig({
        ...validEnvironment,
        JWT_SECRET: 'homedash_super_secret_jwt_key_at_least_32_bytes_long',
      }),
    ).toThrow(/unsafe|default|JWT_SECRET/i);
  });

  it('allows explicit development configuration without production fallbacks', () => {
    const config = loadServerConfig({
      NODE_ENV: 'development',
      PORT: '3000',
      DATABASE_URL: 'postgres://homedash:homedash_secret_password@localhost:5432/homedash',
      AUTH_DATABASE_URL: 'postgres://homedash_auth:development-auth-password@localhost:5432/homedash',
      VALKEY_URL: 'redis://localhost:6379',
      MINIO_ENDPOINT: 'localhost',
      MINIO_PORT: '9000',
      MINIO_ACCESS_KEY: 'minioadmin',
      MINIO_SECRET_KEY: 'minioadminpassword',
      MINIO_DEFAULT_BUCKET: 'homedash-assets',
      JWT_SECRET: 'development-only-secret',
      WEBAUTHN_RP_ID: 'localhost',
      WEBAUTHN_ORIGIN: 'http://localhost:3000',
      CORS_ORIGINS: 'http://localhost:3000',
    });

    expect(config.nodeEnv).toBe('development');
  });

  it.each(['production', 'development'])('requires a separate authentication URL in %s', nodeEnv => {
    const environment: Record<string, string | undefined> = { ...validEnvironment, NODE_ENV: nodeEnv };
    delete environment.AUTH_DATABASE_URL;
    expect(() => loadServerConfig(environment)).toThrow(/AUTH_DATABASE_URL/);
  });

  it.each(['DATABASE_URL', 'AUTH_DATABASE_URL'])('requires a PostgreSQL protocol for %s', field => {
    expect(() => loadServerConfig({ ...validEnvironment, [field]: 'https://operator:password@db/homedash' }))
      .toThrow(new RegExp(field));
  });

  it.each(['postgres://db/homedash', 'postgres://app:password@db/', 'postgres://app:password@db/homedash#fragment'])
    ('rejects ambiguous database connection identity %s', url => {
      expect(() => loadServerConfig({ ...validEnvironment, DATABASE_URL: url })).toThrow(/DATABASE_URL/);
    });

  it('compares decoded database usernames when requiring distinct logins', () => {
    expect(() => loadServerConfig({ ...validEnvironment, AUTH_DATABASE_URL: 'postgresql://a%70p:another@db:5432/homedash' }))
      .toThrow(/distinct|separate.*login/i);
  });

  it('rejects migration credentials in the server environment', () => {
    expect(() => loadServerConfig({ ...validEnvironment, MIGRATION_DATABASE_URL: 'postgres://owner:private-owner-password@db/homedash' }))
      .toThrow(/MIGRATION_DATABASE_URL/);
  });
});


describe('Passkey operator configuration', () => {
  it('leaves bootstrap disabled by default and rejects short operator secrets', () => {
    expect(loadServerConfig(validEnvironment).bootstrapSecret).toBeUndefined();
    expect(() => loadServerConfig({ ...validEnvironment, BOOTSTRAP_SECRET: 'short' })).toThrow(/BOOTSTRAP_SECRET/);
  });
  it('requires a separate operator secret and an origin matching the RP domain', () => {
    expect(() => loadServerConfig({ ...validEnvironment, BOOTSTRAP_SECRET: validEnvironment.JWT_SECRET })).toThrow(/BOOTSTRAP_SECRET/);
    expect(() => loadServerConfig({ ...validEnvironment, WEBAUTHN_ORIGIN: 'https://evil.example.test' })).toThrow(/WEBAUTHN/);
  });
});
