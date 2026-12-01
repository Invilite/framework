import {RequestRateLimiter} from "../../src/utils/RequestRateLimiter";

describe('RequestRateLimiter', () => {
    it('refuses the (limit+1)-th hit inside the window and allows it after the window passes', () => {
        let now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(2, 1000, () => now);

        expect(limiter.consume('user')).toBe(true);
        now = 100;
        expect(limiter.consume('user')).toBe(true);
        now = 200;
        expect(limiter.consume('user')).toBe(false);
        now = 1000;
        expect(limiter.consume('user')).toBe(true);
    });

    it('consumes several units at once and refuses without using the remaining ones', () => {
        let now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(5, 1000, () => now);

        expect(limiter.consume('user', 3)).toBe(true);
        expect(limiter.consume('user', 3)).toBe(false);
        expect(limiter.consume('user', 2)).toBe(true);
        expect(limiter.consume('user', 1)).toBe(false);
        now = 1000;
        expect(limiter.consume('user', 5)).toBe(true);
    });

    it('prune drops keys whose hits all left the window', () => {
        let now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(1, 1000, () => now);
        expect(limiter.consume('old')).toBe(true);
        now = 500;
        expect(limiter.consume('fresh')).toBe(true);

        now = 1000;
        limiter.prune();

        expect(limiter.consume('old')).toBe(true);
        expect(limiter.consume('fresh')).toBe(false);
    });

    it('prunes on its own once the prune interval has passed', () => {
        let now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(1, 100, () => now, {pruneIntervalMs: 1000});
        const prune: jest.SpyInstance = jest.spyOn(limiter, 'prune');

        limiter.consume('first');
        now = 999;
        limiter.consume('second');
        expect(prune).not.toHaveBeenCalled();

        now = 1000;
        limiter.consume('third');
        expect(prune).toHaveBeenCalledTimes(1);
        expect(prune).toHaveBeenCalledWith(1000);

        now = 1500;
        limiter.consume('fourth');
        expect(prune).toHaveBeenCalledTimes(1);
        now = 2000;
        limiter.reserve('fifth');
        expect(prune).toHaveBeenCalledTimes(2);
    });

    it('prunes once a minute by default, counting from the first use', () => {
        let now: number = 5000;
        const limiter: RequestRateLimiter = new RequestRateLimiter(1, 100, () => now);
        const prune: jest.SpyInstance = jest.spyOn(limiter, 'prune');

        now = 0;
        limiter.consume('key');
        now = 59_999;
        limiter.consume('key');
        expect(prune).not.toHaveBeenCalled();
        now = 60_000;
        limiter.consume('key');
        expect(prune).toHaveBeenCalledTimes(1);
    });

    it('allows tells whether one more hit fits without recording it', () => {
        const now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(1, 1000, () => now);

        expect(limiter.allows('user')).toBe(true);
        expect(limiter.allows('user')).toBe(true);
        expect(limiter.consume('user')).toBe(true);
        expect(limiter.allows('user')).toBe(false);
    });

    it('reserve records one hit and returns its time, or null when the key is full', () => {
        let now: number = 10;
        const limiter: RequestRateLimiter = new RequestRateLimiter(2, 1000, () => now);

        expect(limiter.reserve('user')).toBe(10);
        now = 20;
        expect(limiter.reserve('user')).toBe(20);
        now = 30;
        expect(limiter.reserve('user')).toBeNull();
        expect(limiter.consume('user')).toBe(false);
    });

    it('release gives back exactly the hit recorded at the given time', () => {
        let now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(2, 1000, () => now);
        const first: number | null = limiter.reserve('user');
        now = 500;
        expect(limiter.reserve('user')).toBe(500);

        limiter.release('user', first as number);
        limiter.release('user', 12345);
        limiter.release('unknown', 0);

        now = 600;
        expect(limiter.reserve('user')).toBe(600);
        expect(limiter.allows('user')).toBe(false);
        now = 1500;
        expect(limiter.allows('user')).toBe(true);
    });

    it('reset forgets every hit of one key only', () => {
        const now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(1, 1000, () => now);
        limiter.consume('user');
        limiter.consume('other');

        limiter.reset('user');

        expect(limiter.allows('user')).toBe(true);
        expect(limiter.allows('other')).toBe(false);
    });

    it('retryAfterMs is zero while a hit fits and otherwise the time until the oldest hit leaves the window', () => {
        let now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(2, 1000, () => now);

        expect(limiter.retryAfterMs('user')).toBe(0);
        limiter.consume('user');
        now = 300;
        expect(limiter.retryAfterMs('user')).toBe(0);
        limiter.consume('user');
        now = 500;
        expect(limiter.retryAfterMs('user')).toBe(500);
        now = 1000;
        expect(limiter.retryAfterMs('user')).toBe(0);
    });

    it('evicts the oldest inserted key when a new key exceeds maxKeys', () => {
        const now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(1, 1000, () => now, {maxKeys: 2});
        limiter.consume('first');
        limiter.consume('second');

        limiter.consume('third');

        expect(limiter.allows('first')).toBe(true);
        expect(limiter.allows('second')).toBe(false);
        expect(limiter.allows('third')).toBe(false);
    });

    it('drops keys with only expired hits at a due prune before evicting the oldest inserted one', () => {
        let now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(2, 100, () => now, {maxKeys: 2, pruneIntervalMs: 100});
        limiter.consume('kept');
        now = 10;
        limiter.consume('expired');
        now = 50;
        limiter.consume('kept');

        now = 110;
        limiter.consume('new');

        expect(limiter.consume('kept')).toBe(true);
        expect(limiter.consume('kept')).toBe(false);
        expect(limiter.allows('new')).toBe(true);
    });

    it('does not cap keys by default', () => {
        const now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(1, 1000, () => now);
        for (let index: number = 0; index < 1000; index++) {
            limiter.consume(`key-${index}`);
        }

        expect(limiter.allows('key-0')).toBe(false);
    });

    it('evicts the oldest inserted key between prunes even when a later key has expired', () => {
        let now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(1, 100, () => now, {maxKeys: 2, pruneIntervalMs: 10_000});
        limiter.consume('oldest');
        now = 10;
        limiter.consume('expired');

        now = 115;
        limiter.consume('new');

        expect(limiter.allows('oldest')).toBe(true);
        expect(limiter.allows('new')).toBe(false);
    });

    it('does not store a new key whose first hit is refused', () => {
        const now: number = 0;
        const limiter: RequestRateLimiter = new RequestRateLimiter(1, 1000, () => now, {maxKeys: 1});
        limiter.consume('kept');

        expect(limiter.consume('too-costly', 2)).toBe(false);

        expect(limiter.allows('kept')).toBe(false);
    });

    it('keeps pruning after the clock goes backwards', () => {
        let now: number = 1000;
        const limiter: RequestRateLimiter = new RequestRateLimiter(1, 100, () => now, {pruneIntervalMs: 1000});
        const prune: jest.SpyInstance = jest.spyOn(limiter, 'prune');
        limiter.consume('key');

        now = 500;
        limiter.consume('key');
        now = 1499;
        limiter.consume('key');
        expect(prune).not.toHaveBeenCalled();
        now = 1500;
        limiter.consume('key');
        expect(prune).toHaveBeenCalledTimes(1);
    });

    it('does not read the clock when it is constructed', () => {
        const now: jest.Mock<number, []> = jest.fn((): number => 0);

        new RequestRateLimiter(1, 100, now);

        expect(now).not.toHaveBeenCalled();
    });

    it('retryAfterMs is infinite when the limit lets nothing through', () => {
        const limiter: RequestRateLimiter = new RequestRateLimiter(0, 100, (): number => 0);

        expect(limiter.allows('key')).toBe(false);
        expect(limiter.retryAfterMs('key')).toBe(Number.POSITIVE_INFINITY);
    });

    it.each([
        [{maxKeys: 0}],
        [{maxKeys: 1.5}],
        [{maxKeys: -3}],
        [{pruneIntervalMs: -1}],
        [{pruneIntervalMs: Number.NaN}],
    ])('rejects invalid options %j', (options: {maxKeys?: number; pruneIntervalMs?: number}) => {
        expect((): RequestRateLimiter => new RequestRateLimiter(1, 100, (): number => 0, options)).toThrow(RangeError);
    });
});
