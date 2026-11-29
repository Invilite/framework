import PgClient from '../../src/infrastructure/Database/PgClient';
import PostgresRefreshTokenStore from '../../src/services/Session/PostgresRefreshTokenStore';
import {RefreshTokenRecord} from '../../src/services/Session/SessionTypes';
import {TokenRevocation} from '../../src/services/TokenBlacklistService';

interface QueryCall {
    sql: string;
    params: unknown[];
}

interface QueryAnswer {
    rows: unknown[];
    rowCount?: number;
}

function fakeDb(answers: QueryAnswer[]): {db: PgClient; calls: QueryCall[]} {
    const calls: QueryCall[] = [];
    let callIndex: number = 0;
    const query: jest.Mock = jest.fn(async (sql: string, params: unknown[]): Promise<{rows: unknown[]; rowCount: number}> => {
        calls.push({sql, params});
        const answer: QueryAnswer = answers[callIndex] ?? {rows: []};
        callIndex += 1;

        return {rows: answer.rows, rowCount: answer.rowCount ?? answer.rows.length};
    });

    return {db: {query} as unknown as PgClient, calls};
}

const CURRENT_HASH: string = 'a'.repeat(64);
const PREVIOUS_HASH: string = 'b'.repeat(64);

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id: '41',
        user_id: 7,
        channel: 'mobile',
        token_hash: CURRENT_HASH,
        previous_token_hash: PREVIOUS_HASH,
        previous_accepted: true,
        expires_at: new Date('2026-12-29T10:00:00.000Z'),
        revoked_at: null,
        ...overrides,
    };
}

describe('PostgresRefreshTokenStore', () => {
    it('finds by the current or the previous hash and says which', async () => {
        const {db, calls} = fakeDb([{rows: [row()]}, {rows: [row()]}]);
        const store: PostgresRefreshTokenStore = new PostgresRefreshTokenStore(db);

        const byCurrent: RefreshTokenRecord | null = await store.find(CURRENT_HASH);
        const byPrevious: RefreshTokenRecord | null = await store.find(PREVIOUS_HASH);

        expect(calls[0].sql).toContain('token_hash = $1 OR previous_token_hash = $1');
        expect(calls[0].sql).toContain('expires_at::timestamptz AS expires_at');
        expect(calls[0].sql).toContain('revoked_at::timestamptz AS revoked_at');
        expect(calls[0].params).toEqual([CURRENT_HASH]);
        expect(byCurrent).toEqual({
            sessionId: 41,
            userId: 7,
            channel: 'mobile',
            matched: 'current',
            previousAccepted: true,
            expiresAt: new Date('2026-12-29T10:00:00.000Z'),
            revokedAt: null,
        });
        expect(byPrevious?.matched).toBe('previous');
    });

    it('returns null for an unknown hash', async () => {
        const {db} = fakeDb([{rows: []}]);
        const store: PostgresRefreshTokenStore = new PostgresRefreshTokenStore(db);

        await expect(store.find(CURRENT_HASH)).resolves.toBeNull();
    });

    it('returns the inserted session id as a number', async () => {
        const {db, calls} = fakeDb([{rows: [{id: '41'}]}]);
        const store: PostgresRefreshTokenStore = new PostgresRefreshTokenStore(db);

        const sessionId: number = await store.insert({
            userId: 7,
            channel: 'mobile',
            tokenHash: CURRENT_HASH,
            ipAddress: '192.0.2.10',
            userAgent: 'Example/1.0',
            refreshTtlSeconds: 2592000,
        });

        expect(sessionId).toBe(41);
        expect(calls[0].sql).toContain('INSERT INTO public.refresh_tokens');
        expect(calls[0].sql).toContain('RETURNING id');
        expect(calls[0].sql).toContain('make_interval(secs => $6)');
        expect(calls[0].params).toEqual([7, 'mobile', CURRENT_HASH, '192.0.2.10', 'Example/1.0', 2592000]);
    });

    it('throws for an id above Number.MAX_SAFE_INTEGER', async () => {
        const {db} = fakeDb([{rows: [{id: '9007199254740993'}]}]);
        const store: PostgresRefreshTokenStore = new PostgresRefreshTokenStore(db);

        await expect(store.insert({
            userId: 7,
            channel: 'web',
            tokenHash: CURRENT_HASH,
            ipAddress: '192.0.2.10',
            userAgent: '',
            refreshTtlSeconds: 60,
        })).rejects.toThrow('session id');
    });

    it('touch confirms the current token only when the presented hash is still current, and only on a live row', async () => {
        const {db, calls} = fakeDb([{rows: [], rowCount: 1}, {rows: [], rowCount: 0}]);
        const store: PostgresRefreshTokenStore = new PostgresRefreshTokenStore(db);

        await expect(store.touch(41, CURRENT_HASH)).resolves.toBe(true);
        await expect(store.touch(41, CURRENT_HASH)).resolves.toBe(false);

        expect(calls[0].sql).toContain('last_used_at = now()');
        expect(calls[0].sql).toContain('CASE WHEN token_hash = $2 THEN false ELSE previous_accepted END');
        expect(calls[0].sql).toContain('WHERE id = $1 AND revoked_at IS NULL');
        expect(calls[0].params).toEqual([41, CURRENT_HASH]);
    });

    it('rotates in one conditional update', async () => {
        const {db, calls} = fakeDb([{rows: [], rowCount: 1}, {rows: [], rowCount: 0}]);
        const store: PostgresRefreshTokenStore = new PostgresRefreshTokenStore(db);
        const newHash: string = 'c'.repeat(64);

        await expect(store.rotate(41, CURRENT_HASH, newHash, 604800, 2592000)).resolves.toBe(true);
        await expect(store.rotate(41, CURRENT_HASH, newHash, 604800, 2592000)).resolves.toBe(false);

        const sql: string = calls[0].sql;
        expect(sql).toContain('previous_token_hash = token_hash');
        expect(sql).toContain('previous_accepted = true');
        expect(sql).toContain('token_hash = $3');
        expect(sql).toContain('token_issued_at = now()');
        expect(sql).toContain('expires_at = now() + make_interval(secs => $5)');
        expect(sql).toContain('WHERE id = $1 AND token_hash = $2 AND revoked_at IS NULL AND token_issued_at <= now() - make_interval(secs => $4)');
        expect(calls[0].params).toEqual([41, CURRENT_HASH, newHash, 604800, 2592000]);
    });

    it('revokes one session by its id', async () => {
        const {db, calls} = fakeDb([{rows: []}]);
        const store: PostgresRefreshTokenStore = new PostgresRefreshTokenStore(db);

        await store.revoke(41);

        expect(calls[0].sql).toContain('revoked_at = now()');
        expect(calls[0].sql).toContain('WHERE id = $1 AND revoked_at IS NULL');
        expect(calls[0].params).toEqual([41]);
    });

    it('revokeAllForUser returns the revoked session ids', async () => {
        const {db, calls} = fakeDb([{rows: [{id: '41'}, {id: '42'}]}]);
        const store: PostgresRefreshTokenStore = new PostgresRefreshTokenStore(db);

        await expect(store.revokeAllForUser(7)).resolves.toEqual([41, 42]);

        expect(calls[0].sql).toContain('WHERE user_id = $1 AND revoked_at IS NULL');
        expect(calls[0].sql).toContain('RETURNING id');
        expect(calls[0].params).toEqual([7]);
    });

    it('lists revoked sessions inside the window', async () => {
        const revokedAt: Date = new Date('2026-11-29T10:00:00.000Z');
        const {db, calls} = fakeDb([{rows: [{id: '41', user_id: 7, revoked_at: revokedAt}]}]);
        const store: PostgresRefreshTokenStore = new PostgresRefreshTokenStore(db);

        const revocations: TokenRevocation[] = await store.listRevocations(86430);

        expect(calls[0].sql).toContain('revoked_at > now() - make_interval(secs => $1)');
        expect(calls[0].params).toEqual([86430]);
        expect(revocations).toEqual([{userId: 7, revokedAt, sessionId: 41}]);
    });
});
