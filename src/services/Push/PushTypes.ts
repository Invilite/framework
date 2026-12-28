export type PushPlatform = 'android' | 'ios';

export interface PushTarget {
    token: string;
    platform: PushPlatform;
}

export interface PushMessage {
    title: string;
    body: string;
    data: Record<string, string>;
    android?: {channelId?: string; tag?: string; collapseKey?: string};
    ios?: {threadId?: string; collapseId?: string; sound?: string; badge?: number; expiration?: number};
}

export type PushOutcome = 'delivered' | 'unregistered' | 'invalid' | 'failed';

export interface PushResult {
    token: string;
    outcome: PushOutcome;
    error?: string;
}
