import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

type CborValue = Parameters<typeof isoCBOR.encode>[0];

/** A test authenticator: real P-256 keys/signatures and standard WebAuthn wire data. */
export class TestAuthenticator {
  private readonly keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  readonly id = randomBytes(32).toString('base64url');

  registration(challenge: string, rpId = 'localhost', origin = 'http://localhost:3000') {
    const jwk = this.keys.publicKey.export({ format: 'jwk' });
    const publicKey = isoCBOR.encode(new Map<string | number, CborValue>([
      [1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')],
    ]));
    const credentialId = Buffer.from(this.id, 'base64url');
    const length = Buffer.alloc(2); length.writeUInt16BE(credentialId.length);
    const authData = Buffer.concat([
      createHash('sha256').update(rpId).digest(), Buffer.from([0x45]), Buffer.alloc(4),
      Buffer.alloc(16), length, credentialId, publicKey,
    ]);
    return {
      id: this.id, rawId: this.id, type: 'public-key' as const,
      response: {
        clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge, origin, crossOrigin: false })).toString('base64url'),
        attestationObject: Buffer.from(isoCBOR.encode(new Map<string | number, CborValue>([
          ['fmt', 'none'], ['attStmt', new Map()], ['authData', authData],
        ]))).toString('base64url'),
        transports: ['internal' as const],
      },
      authenticatorAttachment: 'platform' as const, clientExtensionResults: {},
    };
  }

  assertion(challenge: string, userId: string, counter = 1, rpId = 'localhost', origin = 'http://localhost:3000', flags = 0x05) {
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin, crossOrigin: false }));
    const count = Buffer.alloc(4); count.writeUInt32BE(counter);
    const authData = Buffer.concat([createHash('sha256').update(rpId).digest(), Buffer.from([flags]), count]);
    const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientData).digest()]), this.keys.privateKey);
    return {
      id: this.id, rawId: this.id, type: 'public-key' as const,
      response: {
        clientDataJSON: clientData.toString('base64url'), authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'), userHandle: Buffer.from(userId).toString('base64url'),
      },
      authenticatorAttachment: 'platform' as const, clientExtensionResults: {},
    };
  }
}
