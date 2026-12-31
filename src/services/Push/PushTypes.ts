export type PushPlatform = 'android' | 'ios';

export interface PushTarget {
    token: string;
    platform: PushPlatform;
}

export type AndroidPushPriority = 'high' | 'normal';
export type IosPushPriority = 10 | 5 | 1;
export type IosInterruptionLevel = 'passive' | 'active' | 'time-sensitive' | 'critical';

export interface PushMessage {
    title: string;
    body: string;
    data: Record<string, string>;
    android?: {channelId?: string; tag?: string; collapseKey?: string; priority?: AndroidPushPriority};
    ios?: {
        threadId?: string;
        collapseId?: string;
        sound?: string;
        badge?: number;
        expiration?: number;
        priority?: IosPushPriority;
        interruptionLevel?: IosInterruptionLevel;
    };
}

export type PushOutcome = 'delivered' | 'unregistered' | 'invalid' | 'failed';

export interface PushResult {
    token: string;
    outcome: PushOutcome;
    error?: string;
}
