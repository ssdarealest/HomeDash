import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { generateRegistrationOptions, generateAuthenticationOptions, verifyRegistrationResponse, verifyAuthenticationResponse,
  type RegistrationResponseJSON, type AuthenticationResponseJSON } from '@simplewebauthn/server';
import type { CacheClient } from '../cache/valkey';
import { signSessionJwt, type SessionPayload } from './jwt';
import type { AccountSession, BootstrapIdentity, IdentityRepository, StoredCredential } from './identity-repository';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const CHALLENGE_TTL = 300;
const SESSION_LIFETIME = 7 * 24 * 3600_000;
interface Challenge {
  operation: 'bootstrap' | 'register' | 'login'; challenge: string; expiresAt: number;
  identity?: BootstrapIdentity; userId?: string; householdId?: string; sessionId?: string;
}
export class PasskeyService {
  constructor(private readonly options: {
    repository: IdentityRepository; cache: CacheClient; jwtSecret: string;
    rpId: string; rpName: string; origin: string; bootstrapSecret?: string;
  }) {}
  private async saveChallenge(value: Omit<Challenge, 'expiresAt'>) {
    const challengeId = randomBytes(32).toString('hex');
    await this.options.cache.set(`passkey:challenge:${challengeId}`, JSON.stringify({ ...value, expiresAt: Date.now() + CHALLENGE_TTL * 1000 }), CHALLENGE_TTL);
    return challengeId;
  }
  private async consumeChallenge(id: string, operation: Challenge['operation'], session?: SessionPayload): Promise<Challenge | null> {
    if (!/^[a-f0-9]{64}$/.test(id)) return null;
    const raw = await this.options.cache.get(`passkey:challenge:${id}`);
    if (!raw) return null;
    let value: Challenge;
    try { value = JSON.parse(raw); } catch { return null; }
    if (!value || typeof value !== 'object' || typeof value.challenge !== 'string' || !Number.isSafeInteger(value.expiresAt) ||
        value.operation !== operation || value.expiresAt <= Date.now()) return null;
    if (operation === 'register' && (!session || value.userId !== session.userId || value.householdId !== session.householdId || value.sessionId !== session.accountSessionId)) return null;
    if (!await this.options.cache.setIfAbsent(`passkey:used:${id}`, '1', CHALLENGE_TTL)) return null;
    await this.options.cache.del(`passkey:challenge:${id}`);
    return value.expiresAt > Date.now() ? value : null;
  }
  private validBootstrapSecret(secret: string | undefined): boolean {
    const expected = this.options.bootstrapSecret;
    if (!expected || !secret || secret.length > 256) return false;
    const first = Buffer.from(expected), second = Buffer.from(secret);
    return first.length === second.length && timingSafeEqual(first, second);
  }
  private async registrationOptions(userId: string, name: string, excluded: StoredCredential[] = []) {
    return generateRegistrationOptions({
      rpID: this.options.rpId, rpName: this.options.rpName,
      userID: Buffer.from(userId), userName: name, userDisplayName: name,
      attestationType: 'none', supportedAlgorithmIDs: [-7, -257],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
      excludeCredentials: excluded.map(key => ({ id: key.id })),
    });
  }
  async bootstrapOptions(secret: string | undefined, input: Omit<BootstrapIdentity, 'userId'>) {
    if (!this.validBootstrapSecret(secret) || !await this.options.repository.canBootstrap()) return null;
    const identity = { ...input, userId: crypto.randomUUID() };
    const options = await this.registrationOptions(identity.userId, identity.fullName);
    const challengeId = await this.saveChallenge({ operation: 'bootstrap', challenge: options.challenge, identity });
    return { challengeId, options };
  }
  private async verifiedCredential(response: RegistrationResponseJSON, challenge: string, userId: string): Promise<StoredCredential | null> {
    const verified = await verifyRegistrationResponse({
      response, expectedChallenge: challenge, expectedOrigin: this.options.origin, expectedRPID: this.options.rpId,
      requireUserVerification: true, supportedAlgorithmIDs: [-7, -257],
    }).catch(() => null);
    if (!verified?.verified) return null;
    const { credential, credentialDeviceType, credentialBackedUp } = verified.registrationInfo;
    return { id: credential.id, userId, publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter, transports: credential.transports ?? [], deviceType: credentialDeviceType, backedUp: credentialBackedUp };
  }
  private async issueSession(value: AccountSession, refreshToken: string) {
    const deadline = Math.floor(value.expiresAt.getTime() / 1000);
    const remaining = deadline - Math.floor(Date.now() / 1000);
    if (remaining <= 0) return null;
    const sessionToken = await signSessionJwt({ userId: value.userId, householdId: value.householdId, role: value.role, accountSessionId: value.id, memberId: value.memberId }, this.options.jwtSecret, Math.min(900, remaining), deadline);
    const payload = JSON.parse(Buffer.from(sessionToken.split('.')[1], 'base64url').toString());
    return { sessionToken, refreshToken, expiresAt: new Date(payload.exp * 1000).toISOString(),
      refreshExpiresAt: value.expiresAt.toISOString(), userId: value.userId, householdId: value.householdId, role: value.role };
  }
  async bootstrapVerify(secret: string | undefined, challengeId: string, response: RegistrationResponseJSON) {
    if (!this.validBootstrapSecret(secret)) return null;
    const challenge = await this.consumeChallenge(challengeId, 'bootstrap');
    if (!challenge?.identity) return null;
    const key = await this.verifiedCredential(response, challenge.challenge, challenge.identity.userId);
    if (!key) return null;
    const refreshToken = randomBytes(32).toString('hex');
    const session = await this.options.repository.bootstrap(challenge.identity, key, digest(refreshToken), new Date(Date.now() + SESSION_LIFETIME));
    return session ? this.issueSession(session, refreshToken) : null;
  }
  async registerOptions(session: SessionPayload) {
    if (!session.accountSessionId || !await this.options.repository.authorize(session)) return null;
    const account = await this.options.repository.account(session.userId, session.householdId);
    if (!account || account.role === 'caregiver_guest') return null;
    const options = await this.registrationOptions(session.userId, account.fullName, await this.options.repository.credentials(session.userId));
    const challengeId = await this.saveChallenge({ operation: 'register', challenge: options.challenge, userId: session.userId, householdId: session.householdId, sessionId: session.accountSessionId });
    return { challengeId, options };
  }
  async registerVerify(session: SessionPayload, challengeId: string, response: RegistrationResponseJSON): Promise<boolean> {
    if (!await this.options.repository.authorize(session)) return false;
    const challenge = await this.consumeChallenge(challengeId, 'register', session);
    if (!challenge) return false;
    const key = await this.verifiedCredential(response, challenge.challenge, session.userId);
    return !!key && this.options.repository.registerCredential(session, key);
  }
  async loginOptions() {
    const options = await generateAuthenticationOptions({ rpID: this.options.rpId, userVerification: 'required' });
    const challengeId = await this.saveChallenge({ operation: 'login', challenge: options.challenge });
    return { challengeId, options };
  }
  async loginVerify(challengeId: string, response: AuthenticationResponseJSON, householdId?: string) {
    const challenge = await this.consumeChallenge(challengeId, 'login');
    if (!challenge) return null;
    const key = await this.options.repository.findCredential(response.id);
    if (!key || response.response.userHandle !== Buffer.from(key.userId).toString('base64url')) return null;
    const verified = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge.challenge, expectedOrigin: this.options.origin,
      expectedRPID: this.options.rpId, requireUserVerification: true,
      credential: { id: key.id, publicKey: Buffer.from(key.publicKey, 'base64url'), counter: key.counter },
    }).catch(() => null);
    if (!verified?.verified) return null;
    const refreshToken = randomBytes(32).toString('hex');
    const session = await this.options.repository.login(key.id, key.counter, verified.authenticationInfo.newCounter, householdId, digest(refreshToken), new Date(Date.now() + SESSION_LIFETIME));
    return session ? this.issueSession(session, refreshToken) : null;
  }
  async refresh(refreshToken: string) {
    const nextToken = randomBytes(32).toString('hex');
    const session = await this.options.repository.refresh(digest(refreshToken), digest(nextToken));
    return session ? this.issueSession(session, nextToken) : null;
  }
}
