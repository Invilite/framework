export const TOKEN_SESSION_REVOKED_EVENT: string = 'token.session.revoked';

export interface TokenSessionRevokedEvent {
    sessionIds: number[];
}
