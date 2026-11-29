import {QueryResult, QueryResultRow} from "pg";
import PostgresRepository from "../../repository/PostgresRepository";
import PgClient from "../../infrastructure/Database/PgClient";
import {RefreshTokenModel} from "../../models/RefreshTokenModel";
import {NewRefreshToken, RefreshTokenRecord, RefreshTokenStore} from "./SessionTypes";
import {TokenRevocation, TokenRevocationSource} from "../TokenBlacklistService";

/** `public.refresh_tokens` (the migration lives in the application). */
export default class PostgresRefreshTokenStore extends PostgresRepository<RefreshTokenModel> implements RefreshTokenStore, TokenRevocationSource {
    public constructor(db: PgClient) {
        super(db, RefreshTokenModel, 'refresh_tokens', 'public');
    }

    public async find(tokenHash: string): Promise<RefreshTokenRecord | null> {
        const result: QueryResult<QueryResultRow> = await this.db.query(
            `SELECT id, user_id, channel, token_hash, previous_accepted, expires_at::timestamptz AS expires_at, revoked_at::timestamptz AS revoked_at
             FROM public.refresh_tokens
             WHERE token_hash = $1 OR previous_token_hash = $1
             LIMIT 1;`,
            [tokenHash],
        );
        const found: QueryResultRow | undefined = result.rows[0];
        if (!found) {
            return null;
        }

        return {
            sessionId: PostgresRefreshTokenStore.sessionIdOf(found.id),
            userId: Number(found.user_id),
            channel: String(found.channel),
            matched: found.token_hash === tokenHash ? 'current' : 'previous',
            previousAccepted: found.previous_accepted === true,
            expiresAt: found.expires_at ?? null,
            revokedAt: found.revoked_at ?? null,
        };
    }

    public async insert(token: NewRefreshToken): Promise<number> {
        const result: QueryResult<QueryResultRow> = await this.db.query(
            `INSERT INTO public.refresh_tokens (user_id, channel, token_hash, ip_address, user_agent, created_at, token_issued_at, expires_at)
             VALUES ($1, $2, $3, $4, $5, now(), now(), now() + make_interval(secs => $6))
             RETURNING id;`,
            [token.userId, token.channel, token.tokenHash, token.ipAddress, token.userAgent, token.refreshTtlSeconds],
        );

        return PostgresRefreshTokenStore.sessionIdOf(result.rows[0]?.id);
    }

    public async touch(sessionId: number, presentedHash: string): Promise<boolean> {
        const result: QueryResult<QueryResultRow> = await this.db.query(
            `UPDATE public.refresh_tokens
             SET last_used_at = now(), previous_accepted = CASE WHEN token_hash = $2 THEN false ELSE previous_accepted END
             WHERE id = $1 AND revoked_at IS NULL;`,
            [sessionId, presentedHash],
        );

        return (result.rowCount ?? 0) > 0;
    }

    public async rotate(sessionId: number, currentHash: string, newHash: string, rotateAfterSeconds: number, refreshTtlSeconds: number): Promise<boolean> {
        const result: QueryResult<QueryResultRow> = await this.db.query(
            `UPDATE public.refresh_tokens
             SET previous_token_hash = token_hash, previous_accepted = true, token_hash = $3, token_issued_at = now(), expires_at = now() + make_interval(secs => $5)
             WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL AND token_issued_at <= now() - make_interval(secs => $4);`,
            [sessionId, currentHash, newHash, rotateAfterSeconds, refreshTtlSeconds],
        );

        return (result.rowCount ?? 0) > 0;
    }

    public async revoke(sessionId: number): Promise<void> {
        await this.db.query(`UPDATE public.refresh_tokens SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL;`, [sessionId]);
    }

    public async revokeAllForUser(userId: number): Promise<number[]> {
        const result: QueryResult<QueryResultRow> = await this.db.query(
            `UPDATE public.refresh_tokens SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL RETURNING id;`,
            [userId],
        );

        return result.rows.map((revoked: QueryResultRow): number => PostgresRefreshTokenStore.sessionIdOf(revoked.id));
    }

    public async listRevocations(windowSeconds: number): Promise<TokenRevocation[]> {
        const result: QueryResult<QueryResultRow> = await this.db.query(
            `SELECT id, user_id, revoked_at::timestamptz AS revoked_at
             FROM public.refresh_tokens
             WHERE revoked_at > now() - make_interval(secs => $1);`,
            [windowSeconds],
        );

        return result.rows.map((revoked: QueryResultRow): TokenRevocation => ({
            userId: Number(revoked.user_id),
            revokedAt: revoked.revoked_at,
            sessionId: PostgresRefreshTokenStore.sessionIdOf(revoked.id),
        }));
    }

    private static sessionIdOf(value: unknown): number {
        const sessionId: number = Number(value);
        if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
            throw new Error(`Refresh token store returned an unusable session id: ${String(value)}`);
        }

        return sessionId;
    }
}
