import {PlatformPushSender} from '../../src/services/Push/PlatformPushSender';
import {PushSender} from '../../src/services/Push/PushSender';
import {PushMessage, PushResult, PushTarget} from '../../src/services/Push/PushTypes';

const message: PushMessage = {title: 'Hello', body: 'World', data: {}};
const targets: PushTarget[] = [
    {token: 'i1', platform: 'ios'},
    {token: 'a1', platform: 'android'},
    {token: 'i2', platform: 'ios'},
];

class RecordingSender implements PushSender {
    public readonly tokens: string[] = [];

    public async send(received: PushTarget[]): Promise<PushResult[]> {
        this.tokens.push(...received.map((target: PushTarget): string => target.token));
        return received.map((target: PushTarget): PushResult => ({token: target.token, outcome: 'delivered'}));
    }
}

describe('PlatformPushSender', () => {
    it('gives each sender only its own tokens and keeps the order of targets', async () => {
        const android: RecordingSender = new RecordingSender();
        const ios: RecordingSender = new RecordingSender();
        const results: PushResult[] = await new PlatformPushSender({android, ios}).send(targets, message);

        expect(android.tokens).toEqual(['a1']);
        expect(ios.tokens).toEqual(['i1', 'i2']);
        expect(results.map((result: PushResult): string => result.token)).toEqual(['i1', 'a1', 'i2']);
    });

    it('fails targets of a platform without a sender instead of handing them to the other one', async () => {
        const android: RecordingSender = new RecordingSender();
        const sender: PlatformPushSender = new PlatformPushSender({android});
        const results: PushResult[] = await sender.send(targets, message);

        expect(android.tokens).toEqual(['a1']);
        expect(results.map((result: PushResult): string => result.outcome)).toEqual(['failed', 'delivered', 'failed']);
        expect(sender.supports('android')).toBe(true);
        expect(sender.supports('ios')).toBe(false);
    });

    it('keeps the results of one platform when the sender of the other rejects', async () => {
        const android: PushSender = {
            send: async (): Promise<PushResult[]> => {
                throw new Error('access token request failed');
            },
        };
        const results: PushResult[] = await new PlatformPushSender({android, ios: new RecordingSender()}).send(targets, message);

        expect(results).toEqual([
            {token: 'i1', outcome: 'delivered'},
            {token: 'a1', outcome: 'failed', error: 'access token request failed'},
            {token: 'i2', outcome: 'delivered'},
        ]);
    });
});
