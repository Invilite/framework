import {createPrivateKey, KeyObject} from 'node:crypto';

export class FcmServiceAccount {
    public readonly projectId: string;
    public readonly clientEmail: string;
    public readonly privateKey: KeyObject;

    private constructor(projectId: string, clientEmail: string, privateKey: KeyObject) {
        this.projectId = projectId;
        this.clientEmail = clientEmail;
        this.privateKey = privateKey;
    }

    public static parse(json: string): FcmServiceAccount {
        let parsed: unknown;
        try {
            parsed = JSON.parse(json);
        } catch {
            throw new Error('FcmServiceAccount: not a JSON object');
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            throw new Error('FcmServiceAccount: not a JSON object');
        }
        const fields: Record<string, unknown> = parsed as Record<string, unknown>;
        const projectId: string = FcmServiceAccount.requireString(fields, 'project_id');
        const clientEmail: string = FcmServiceAccount.requireString(fields, 'client_email');
        const privateKeyPem: string = FcmServiceAccount.requireString(fields, 'private_key');
        let privateKey: KeyObject;
        try {
            privateKey = createPrivateKey(privateKeyPem);
        } catch {
            throw new Error('FcmServiceAccount: invalid private key');
        }
        return new FcmServiceAccount(projectId, clientEmail, privateKey);
    }

    private static requireString(fields: Record<string, unknown>, name: string): string {
        const value: unknown = fields[name];
        if (typeof value !== 'string' || value === '') {
            throw new Error(`FcmServiceAccount: missing "${name}"`);
        }
        return value;
    }
}
