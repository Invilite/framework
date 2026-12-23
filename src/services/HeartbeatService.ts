import {Codec, JetStreamClient, KV, Msg, NatsConnection, StringCodec} from "nats";
import {NatsError, Subscription} from "nats/lib/nats-base-client/core";
import {StorageType} from "nats/lib/jetstream/jsapi_types";
import {KvEntry} from "nats/lib/jetstream/types";
import HeartbeatTracker, {HEARTBEAT_TTL_MS} from "./HeartbeatTracker";

export default class HeartbeatService {
    private readonly jetStreamClient: JetStreamClient;
    private status: Promise<KV> | null = null;
    private readonly sc: Codec<string> = StringCodec();

    public constructor(private readonly nats: NatsConnection, private readonly namespace: string) {
        this.jetStreamClient = nats.jetstream({
            timeout: 10_000,
        });
    }

    public async beat(key: string): Promise<void> {
        const payload: Uint8Array = this.sc.encode(JSON.stringify({
            alive: true,
        }));

        this.nats.publish(`heartbeat.${this.namespace}.${key}`, payload);

        await this.withStatus((status: KV): Promise<number> => status.put(`${this.namespace}.${key}`, payload));
    }

    public async isAlive(key: string): Promise<boolean> {
        const response: KvEntry | null = await this.withStatus(
            (status: KV): Promise<KvEntry | null> => status.get(`${this.namespace}.${key}`),
        );

        if (!response) {
            return false;
        }

        const entry = JSON.parse(response.string());

        return entry.alive;
    }

    public async trackAll(): Promise<HeartbeatTracker> {
        return this.withStatus(async (status: KV): Promise<HeartbeatTracker> => {
            const tracker: HeartbeatTracker = new HeartbeatTracker(this.nats, status, this.namespace);
            await tracker.start();
            return tracker;
        });
    }

    private async withStatus<Result>(operation: (status: KV) => Promise<Result>): Promise<Result> {
        const pending: Promise<KV> = this.getStatus();
        const status: KV = await pending;
        try {
            return await operation(status);
        } catch (error) {
            if (this.status === pending) {
                this.status = null;
            }
            throw error;
        }
    }

    private getStatus(): Promise<KV> {
        if (this.status === null) {
            const pending: Promise<KV> = this.jetStreamClient.views.kv("heartbeat", {
                timeout: 5_000,
                ttl: HEARTBEAT_TTL_MS,
                storage: StorageType.Memory,
            });
            this.status = pending;
            pending.catch((): void => {
                if (this.status === pending) {
                    this.status = null;
                }
            });
        }

        return this.status;
    }

    public async watch(key: string, callback: (isAlive: boolean) => void): Promise<() => void> {
        let lastStatus: boolean = await this.isAlive(key);
        let timeout: NodeJS.Timeout | null = null;

        const restartTimeout: () => void = (): void => {
            if (timeout) {
                clearTimeout(timeout);
            }

            timeout = setTimeout((): void => {
                if (lastStatus) {
                    callback(false);
                    lastStatus = false;
                }
            }, HEARTBEAT_TTL_MS);
        }

        const notify = (error: NatsError | null, message: Msg): void => {
            if (error) {
                if (!subscription.isClosed()) {
                    subscription.unsubscribe();
                }
                return;
            }

            let payload: {alive?: unknown} | null;
            try {
                payload = JSON.parse(message.string());
            } catch {
                return;
            }

            if (payload === null || typeof payload.alive !== 'boolean') {
                return;
            }

            const alive: boolean = payload.alive;
            if (lastStatus != alive) {
                callback(alive);
            }
            lastStatus = alive;
            restartTimeout();
        }

        const subscription: Subscription = this.nats.subscribe(`heartbeat.${this.namespace}.${key}`, {
            callback: notify,
        });

        return (): void => {
            subscription.unsubscribe();
            if (timeout) {
                clearTimeout(timeout);
                timeout = null;
            }
        }
    }
}
