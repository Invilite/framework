export const TOKEN_ACCOUNT_REVOKED_EVENT: string = 'token.account.revoked';

export interface TokenAccountRevokedEvent {
    userId: number;
    revokedAt: Date;
}
