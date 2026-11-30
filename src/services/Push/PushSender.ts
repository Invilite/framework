import {PushMessage, PushResult, PushTarget} from './PushTypes';

export interface PushSender {
    send(targets: PushTarget[], message: PushMessage): Promise<PushResult[]>;
}
