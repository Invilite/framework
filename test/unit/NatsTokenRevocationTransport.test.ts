import {Codec, Events, JSONCodec} from "nats";
import NatsTokenRevocationTransport, {
    REVOCATION_CONFIRM_TIMEOUT_MS,
    TOKEN_REVOCATION_SUBJECT,
} from "../../src/services/NatsTokenRevocationTransport";

interface FakeStatus {
    type: string;
    data: string;
}

type MessageCallback = (error: Error | null, message: {data: Uint8Array}) => void;

const jsonCodec: Codec<unknown> = JSONCodec();

class FakeNatsConnection {
    public published: string[] = [];
    public payloads: unknown[] = [];
    public subscriptions: number = 0;
    public flush: jest.Mock = jest.fn(async (): Promise<void> => undefined);
    private readonly statuses: FakeStatus[] = [];
    private wake: (() => void) | null = null;
    private closed: boolean = false;
    private callback: MessageCallback | null = null;

    public publish(subject: string, data: Uint8Array): void {
        this.published.push(subject);
        this.payloads.push(jsonCodec.decode(data));
    }

    public subscribe(_subject: string, options: {callback: MessageCallback}): {unsubscribe: () => void} {
        this.subscriptions++;
        this.callback = options.callback;
        return {unsubscribe: (): void => undefined};
    }

    public deliver(payload: unknown): void {
        this.callback?.(null, {data: jsonCodec.encode(payload)});
    }

    public emitStatus(status: FakeStatus): void {
        this.statuses.push(status);
        this.wake?.();
    }

    public close(): void {
        this.closed = true;
        this.wake?.();
    }

    public status(): AsyncIterable<FakeStatus> {
        const connection: FakeNatsConnection = this;
        return {
            async *[Symbol.asyncIterator](): AsyncGenerator<FakeStatus> {
                while (true) {
                    while (connection.statuses.length > 0) {
                        yield connection.statuses.shift() as FakeStatus;
                    }
                    if (connection.closed) {
                        return;
                    }
                    await new Promise<void>((resolve: () => void): void => {
                        connection.wake = resolve;
                    });
                }
            },
        };
    }
}

async function settle(): Promise<void> {
    for (let round: number = 0; round < 5; round++) {
        await Promise.resolve();
    }
}

describe("NatsTokenRevocationTransport", () => {
    afterEach((): void => {
        jest.useRealTimers();
    });

    it("publishes account messages with expiresAt and sessionIds and waits for the server confirmation", async () => {
        const connection: FakeNatsConnection = new FakeNatsConnection();
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);
        const revokedAt: Date = new Date('2026-11-29T10:00:00.000Z');
        const expiresAt: Date = new Date('2026-11-30T10:00:30.000Z');

        await transport.publishAccountRevocation([7], revokedAt, expiresAt, [41]);

        expect(connection.published).toEqual([TOKEN_REVOCATION_SUBJECT]);
        expect(connection.payloads).toEqual([{userIds: [7], revokedAt: revokedAt.toISOString(), expiresAt: expiresAt.toISOString(), sessionIds: [41]}]);
        expect(connection.flush).toHaveBeenCalledTimes(1);
    });

    it("publishes session messages without userIds", async () => {
        const connection: FakeNatsConnection = new FakeNatsConnection();
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);
        const expiresAt: Date = new Date('2026-11-30T10:00:30.000Z');

        await transport.publishSessionRevocation([41], expiresAt);

        expect(connection.payloads).toEqual([{sessionIds: [41], expiresAt: expiresAt.toISOString()}]);
        expect(connection.flush).toHaveBeenCalledTimes(1);
    });

    it("passes expiresAt null for an account message of an old instance", async () => {
        const connection: FakeNatsConnection = new FakeNatsConnection();
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);
        const handler: jest.Mock = jest.fn();
        await transport.subscribeToRevocations(handler);

        connection.deliver({userIds: [7], revokedAt: '2026-11-29T10:00:00.000Z'});

        expect(handler).toHaveBeenCalledWith([7], new Date('2026-11-29T10:00:00.000Z'), null);
    });

    it("delivers sessionIds of account messages to session subscribers", async () => {
        const connection: FakeNatsConnection = new FakeNatsConnection();
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);
        const accounts: jest.Mock = jest.fn();
        const sessions: jest.Mock = jest.fn();
        await transport.subscribeToRevocations(accounts);
        await transport.subscribeToSessionRevocations(sessions);

        connection.deliver({userIds: [7], revokedAt: '2026-11-29T10:00:00.000Z', expiresAt: '2026-11-30T10:00:30.000Z', sessionIds: [41, 42]});

        expect(connection.subscriptions).toBe(1);
        expect(accounts).toHaveBeenCalledWith([7], new Date('2026-11-29T10:00:00.000Z'), new Date('2026-11-30T10:00:30.000Z'));
        expect(sessions).toHaveBeenCalledWith([41, 42], new Date('2026-11-30T10:00:30.000Z'));
    });

    it("never calls the account handler for a session message", async () => {
        const connection: FakeNatsConnection = new FakeNatsConnection();
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);
        const accounts: jest.Mock = jest.fn();
        const sessions: jest.Mock = jest.fn();
        await transport.subscribeToRevocations(accounts);
        await transport.subscribeToSessionRevocations(sessions);

        connection.deliver({sessionIds: [41], expiresAt: '2026-11-30T10:00:30.000Z'});

        expect(accounts).not.toHaveBeenCalled();
        expect(sessions).toHaveBeenCalledWith([41], new Date('2026-11-30T10:00:30.000Z'));
    });

    it("ignores a payload that is not an object", async () => {
        const connection: FakeNatsConnection = new FakeNatsConnection();
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);
        const accounts: jest.Mock = jest.fn();
        await transport.subscribeToRevocations(accounts);

        expect((): void => connection.deliver(null)).not.toThrow();
        expect((): void => connection.deliver(42)).not.toThrow();
        expect(accounts).not.toHaveBeenCalled();
    });

    it("ignores ids that are not numbers", async () => {
        const connection: FakeNatsConnection = new FakeNatsConnection();
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);
        const accounts: jest.Mock = jest.fn();
        const sessions: jest.Mock = jest.fn();
        await transport.subscribeToRevocations(accounts);
        await transport.subscribeToSessionRevocations(sessions);

        connection.deliver({userIds: ['7'], revokedAt: '2026-11-29T10:00:00.000Z', sessionIds: ['41']});

        expect(accounts).not.toHaveBeenCalled();
        expect(sessions).not.toHaveBeenCalled();
    });

    it("rejects a publish when the confirmation fails", async () => {
        const connection: FakeNatsConnection = new FakeNatsConnection();
        connection.flush.mockRejectedValue(new Error('connection closed'));
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);

        await expect(transport.publishSessionRevocation([41], new Date())).rejects.toThrow('connection closed');
    });

    it("rejects a publish when the confirmation does not arrive in time", async () => {
        jest.useFakeTimers();
        const connection: FakeNatsConnection = new FakeNatsConnection();
        connection.flush.mockImplementation((): Promise<void> => new Promise<void>((): void => undefined));
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);

        const pending: Promise<void> = transport.publishAccountRevocation([7], new Date(), new Date(), []);
        const assertion: Promise<void> = expect(pending).rejects.toThrow();
        jest.advanceTimersByTime(REVOCATION_CONFIRM_TIMEOUT_MS + 1);

        await assertion;
    });

    it("subscribeToReconnects calls the handler on reconnect events only", async () => {
        const connection: FakeNatsConnection = new FakeNatsConnection();
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);
        const handler: jest.Mock = jest.fn();

        transport.subscribeToReconnects(handler);
        connection.emitStatus({type: Events.Disconnect, data: ''});
        connection.emitStatus({type: Events.Reconnect, data: ''});
        await settle();
        connection.close();
        await settle();

        expect(handler).toHaveBeenCalledTimes(1);
    });

    it("a failing reconnect handler does not stop later reconnects", async () => {
        const connection: FakeNatsConnection = new FakeNatsConnection();
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);
        const handler: jest.Mock = jest.fn()
            .mockRejectedValueOnce(new Error('reload failed'))
            .mockResolvedValueOnce(undefined);

        transport.subscribeToReconnects(handler);
        connection.emitStatus({type: Events.Reconnect, data: ''});
        await settle();
        connection.emitStatus({type: Events.Reconnect, data: ''});
        await settle();

        expect(handler).toHaveBeenCalledTimes(2);
        connection.close();
        await settle();
    });

    it("stop() ends the reconnect watch", async () => {
        const connection: FakeNatsConnection = new FakeNatsConnection();
        const transport: NatsTokenRevocationTransport = new NatsTokenRevocationTransport(connection as never);
        const handler: jest.Mock = jest.fn();

        transport.subscribeToReconnects(handler);
        transport.stop();
        connection.emitStatus({type: Events.Reconnect, data: ''});
        await settle();

        expect(handler).not.toHaveBeenCalled();
        connection.close();
        await settle();
    });
});
