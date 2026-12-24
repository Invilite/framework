import {createPrivateKey, KeyObject} from 'node:crypto';

const IDENTIFIER_PATTERN: RegExp = /^[A-Z0-9]{10}$/;

export class ApnsKey {
    public readonly keyId: string;
    public readonly teamId: string;
    public readonly privateKey: KeyObject;

    private constructor(keyId: string, teamId: string, privateKey: KeyObject) {
        this.keyId = keyId;
        this.teamId = teamId;
        this.privateKey = privateKey;
    }

    public static parse(pem: string, keyId: string, teamId: string): ApnsKey {
        if (!IDENTIFIER_PATTERN.test(keyId)) {
            throw new Error('ApnsKey: the key id must be 10 uppercase letters or digits');
        }
        if (!IDENTIFIER_PATTERN.test(teamId)) {
            throw new Error('ApnsKey: the team id must be 10 uppercase letters or digits');
        }
        let privateKey: KeyObject;
        try {
            privateKey = createPrivateKey(pem);
        } catch {
            throw new Error('ApnsKey: invalid private key');
        }
        if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
            throw new Error('ApnsKey: the private key is not a P-256 key');
        }
        return new ApnsKey(keyId, teamId, privateKey);
    }
}
