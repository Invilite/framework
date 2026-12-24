import {generateKeyPairSync} from 'node:crypto';
import {ApnsKey} from '../../src/services/Push/ApnsKey';

const pem: string = generateKeyPairSync('ec', {namedCurve: 'P-256'})
    .privateKey.export({type: 'pkcs8', format: 'pem'}) as string;

describe('ApnsKey.parse', () => {
    it('reads a P-256 key with its identifiers', () => {
        const key: ApnsKey = ApnsKey.parse(pem, 'ABCDE12345', 'TEAM123456');

        expect(key.keyId).toBe('ABCDE12345');
        expect(key.teamId).toBe('TEAM123456');
        expect(key.privateKey.type).toBe('private');
    });

    it.each(['', 'abcde12345', 'ABCDE1234', 'ABCDE12345\n'])('rejects the identifier %j', (identifier: string) => {
        expect(() => ApnsKey.parse(pem, identifier, 'TEAM123456')).toThrow('ApnsKey: the key id must be');
        expect(() => ApnsKey.parse(pem, 'ABCDE12345', identifier)).toThrow('ApnsKey: the team id must be');
    });

    it('rejects a broken key without repeating its content', () => {
        const secret: string = 'not-a-pem-secret-material';
        let message: string = '';
        try {
            ApnsKey.parse(secret, 'ABCDE12345', 'TEAM123456');
        } catch (error: unknown) {
            message = (error as Error).message;
        }

        expect(message).toBe('ApnsKey: invalid private key');
    });

    it('rejects a key of another kind, which APNs would refuse on every push', () => {
        const rsaPem: string = generateKeyPairSync('rsa', {modulusLength: 2048})
            .privateKey.export({type: 'pkcs8', format: 'pem'}) as string;

        expect(() => ApnsKey.parse(rsaPem, 'ABCDE12345', 'TEAM123456')).toThrow('ApnsKey: the private key is not a P-256 key');
    });
});
