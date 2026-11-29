import {Codec, Events, JSONCodec, Msg, NatsConnection, Status, Sub} from "nats";
import {NatsError} from "nats/lib/nats-base-client/core";
import {AccountRevocationHandler, SessionRevocationHandler, TokenRevocationTransport} from "./TokenBlacklistService";

export const TOKEN_REVOCATION_SUBJECT: string = 'token.revocation';

export const REVOCATION_CONFIRM_TIMEOUT_MS: number = 5_000;

interface RevocationMessage {
    userIds?: unknown;
    revokedAt?: unknown;
    expiresAt?: unknown;
    sessionIds?: unknown;
}

const revocationCodec: Codec<RevocationMessage> = JSONCodec();

export default class NatsTokenRevocationTransport implements TokenRevocationTransport {
    private subscription: Sub<Msg> | null = null;
    private reconnectsStopped: boolean = false;
    private readonly accountHandlers: AccountRevocationHandler[] = [];
    private readonly sessionHandlers: SessionRevocationHandler[] = [];

    public constructor(private readonly nats: NatsConnection) {
    }

    public async publishAccountRevocation(userIds: number[], revokedAt: Date, expiresAt: Date, sessionIds: number[]): Promise<void> {
        this.nats.publish(TOKEN_REVOCATION_SUBJECT, revocationCodec.encode({
            userIds,
            revokedAt: revokedAt.toISOString(),
            expiresAt: expiresAt.toISOString(),
            sessionIds,
        }));
        await this.confirmDelivery();
    }

    public async publishSessionRevocation(sessionIds: number[], expiresAt: Date): Promise<void> {
        this.nats.publish(TOKEN_REVOCATION_SUBJECT, revocationCodec.encode({
            sessionIds,
            expiresAt: expiresAt.toISOString(),
        }));
        await this.confirmDelivery();
    }

    public async subscribeToRevocations(handler: AccountRevocationHandler): Promise<void> {
        this.accountHandlers.push(handler);
        this.ensureSubscription();
    }

    public async subscribeToSessionRevocations(handler: SessionRevocationHandler): Promise<void> {
        this.sessionHandlers.push(handler);
        this.ensureSubscription();
    }

    public subscribeToReconnects(handler: () => void | Promise<void>): void {
        this.reconnectsStopped = false;
        void this.watchReconnects(handler).catch((): void => undefined);
    }

    public stop(): void {
        this.subscription?.unsubscribe();
        this.subscription = null;
        this.reconnectsStopped = true;
    }

    private async watchReconnects(handler: () => void | Promise<void>): Promise<void> {
        for await (const status of this.nats.status() as AsyncIterable<Status>) {
            if (this.reconnectsStopped) {
                return;
            }
            if (status.type === Events.Reconnect) {
                await Promise.resolve().then(handler).catch((): void => undefined);
            }
        }
    }

    private ensureSubscription(): void {
        if (this.subscription !== null) {
            return;
        }

        this.subscription = this.nats.subscribe(TOKEN_REVOCATION_SUBJECT, {
            callback: (error: NatsError | null, message: Msg): void => {
                if (error) {
                    return;
                }

                let event: unknown;
                try {
                    event = revocationCodec.decode(message.data);
                } catch {
                    return;
                }
                if (typeof event === 'object' && event !== null) {
                    this.dispatch(event as RevocationMessage);
                }
            },
        });
    }

    private dispatch(event: RevocationMessage): void {
        const expiresAt: Date | null = NatsTokenRevocationTransport.dateOf(event.expiresAt);

        const userIds: number[] = NatsTokenRevocationTransport.numbersOf(event.userIds);
        const revokedAt: Date | null = NatsTokenRevocationTransport.dateOf(event.revokedAt);
        if (userIds.length > 0 && revokedAt !== null) {
            for (const handler of this.accountHandlers) {
                NatsTokenRevocationTransport.invoke((): void | Promise<void> => handler(userIds, revokedAt, expiresAt));
            }
        }

        const sessionIds: number[] = NatsTokenRevocationTransport.numbersOf(event.sessionIds);
        if (sessionIds.length > 0) {
            for (const handler of this.sessionHandlers) {
                NatsTokenRevocationTransport.invoke((): void | Promise<void> => handler(sessionIds, expiresAt));
            }
        }
    }

    private static invoke(call: () => void | Promise<void>): void {
        try {
            const result: void | Promise<void> = call();
            if (result instanceof Promise) {
                result.catch((): void => undefined);
            }
        } catch {
            return;
        }
    }

    private async confirmDelivery(): Promise<void> {
        let timer: NodeJS.Timeout | undefined;
        const timeout: Promise<never> = new Promise<never>((_resolve: (value: never) => void, reject: (reason: Error) => void): void => {
            timer = setTimeout((): void => reject(new Error(`NATS did not confirm the revocation within ${REVOCATION_CONFIRM_TIMEOUT_MS} ms`)), REVOCATION_CONFIRM_TIMEOUT_MS);
        });
        try {
            await Promise.race([this.nats.flush(), timeout]);
        } finally {
            clearTimeout(timer);
        }
    }

    private static numbersOf(value: unknown): number[] {
        return Array.isArray(value) ? value.filter((id: unknown): id is number => typeof id === 'number') : [];
    }

    private static dateOf(value: unknown): Date | null {
        if (typeof value !== 'string') {
            return null;
        }
        const date: Date = new Date(value);
        return isNaN(date.getTime()) ? null : date;
    }
}
