import {PushSender} from './PushSender';
import {PushMessage, PushPlatform, PushResult, PushTarget} from './PushTypes';

export type PlatformPushSenders = Partial<Record<PushPlatform, PushSender>>;

export class PlatformPushSender implements PushSender {
    public constructor(private readonly senders: PlatformPushSenders) {
    }

    public supports(platform: PushPlatform): boolean {
        return this.senders[platform] !== undefined;
    }

    public async send(targets: PushTarget[], message: PushMessage): Promise<PushResult[]> {
        const indexesByPlatform: Map<PushPlatform, number[]> = new Map<PushPlatform, number[]>();
        targets.forEach((target: PushTarget, index: number): void => {
            const indexes: number[] = indexesByPlatform.get(target.platform) ?? [];
            indexes.push(index);
            indexesByPlatform.set(target.platform, indexes);
        });
        const results: PushResult[] = new Array<PushResult>(targets.length);
        await Promise.all([...indexesByPlatform].map(async ([platform, indexes]: [PushPlatform, number[]]): Promise<void> => {
            const platformTargets: PushTarget[] = indexes.map((index: number): PushTarget => targets[index]);
            const platformResults: PushResult[] = await this.sendTo(platform, platformTargets, message);
            indexes.forEach((index: number, position: number): void => {
                results[index] = platformResults[position];
            });
        }));
        return results;
    }

    private async sendTo(platform: PushPlatform, targets: PushTarget[], message: PushMessage): Promise<PushResult[]> {
        const sender: PushSender | undefined = this.senders[platform];
        if (sender === undefined) {
            return PlatformPushSender.failed(targets, `no sender for ${platform}`);
        }
        try {
            return await sender.send(targets, message);
        } catch (error: unknown) {
            return PlatformPushSender.failed(targets, error instanceof Error ? error.message : 'sender failed');
        }
    }

    private static failed(targets: PushTarget[], error: string): PushResult[] {
        return targets.map((target: PushTarget): PushResult => ({token: target.token, outcome: 'failed', error}));
    }
}
