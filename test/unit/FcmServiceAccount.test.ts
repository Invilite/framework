import {generateKeyPairSync} from 'node:crypto';
import {FcmServiceAccount} from '../../src/services/Push/FcmServiceAccount';

const privateKeyPem: string = generateKeyPairSync('rsa', {modulusLength: 2048})
    .privateKey.export({type: 'pkcs8', format: 'pem'}) as string;

function buildJson(overrides: Record<string, unknown>): string {
    return JSON.stringify({
        project_id: 'example-project',
        client_email: 'sender@example-project.iam.example.com',
        private_key: privateKeyPem,
        ...overrides,
    });
}

describe('FcmServiceAccount.parse', () => {
    it('reads the fields of a valid service account', () => {
        const account: FcmServiceAccount = FcmServiceAccount.parse(buildJson({}));

        expect(account.projectId).toBe('example-project');
        expect(account.clientEmail).toBe('sender@example-project.iam.example.com');
        expect(account.privateKey.type).toBe('private');
        expect(account.privateKey.asymmetricKeyType).toBe('rsa');
    });

    it.each(['project_id', 'client_email', 'private_key'])('throws when "%s" is missing', (field: string) => {
        const overrides: Record<string, unknown> = {[field]: undefined};

        expect(() => FcmServiceAccount.parse(buildJson(overrides))).toThrow(`FcmServiceAccount: missing "${field}"`);
    });

    it('throws when a field is not a non-empty string', () => {
        expect(() => FcmServiceAccount.parse(buildJson({project_id: 5}))).toThrow('FcmServiceAccount: missing "project_id"');
        expect(() => FcmServiceAccount.parse(buildJson({client_email: ''}))).toThrow('FcmServiceAccount: missing "client_email"');
    });

    it('throws without key material when the private key is not a PEM', () => {
        const secret: string = 'not-a-pem-secret-material';

        let message: string = '';
        try {
            FcmServiceAccount.parse(buildJson({private_key: secret}));
        } catch (error: unknown) {
            message = (error as Error).message;
        }

        expect(message).toBe('FcmServiceAccount: invalid private key');
        expect(message).not.toContain(secret);
    });

    it('throws when the input is not a JSON object', () => {
        expect(() => FcmServiceAccount.parse('nope')).toThrow('FcmServiceAccount: not a JSON object');
        expect(() => FcmServiceAccount.parse('[1]')).toThrow('FcmServiceAccount: not a JSON object');
        expect(() => FcmServiceAccount.parse('null')).toThrow('FcmServiceAccount: not a JSON object');
    });
});
