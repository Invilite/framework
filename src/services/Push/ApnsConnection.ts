import {ClientHttp2Session, ClientHttp2Stream, connect, constants, IncomingHttpHeaders, IncomingHttpStatusHeader} from 'node:http2';
import {connect as connectTcp, Socket} from 'node:net';
import {connect as connectTls} from 'node:tls';

export interface ApnsRequest {
    path: string;
    headers: Record<string, string>;
    body: string;
}

export interface ApnsResponse {
    status: number;
    body: string;
}

export interface ApnsTransport {
    post(request: ApnsRequest): Promise<ApnsResponse>;
    close(): void;
}

const MAXIMUM_LOST_SESSIONS: number = 3;

export class ApnsTimeoutError extends Error {
    public constructor() {
        super('timeout');
        this.name = 'ApnsTimeoutError';
    }
}

class ApnsSession {
    public readonly ready: Promise<void>;
    private readonly socket: Socket;
    private readonly session: ClientHttp2Session;
    private readonly waiting: Array<() => void> = [];
    private activeStreams: number = 0;
    private streamLimit: number = 1;
    private established: boolean = false;
    private retired: boolean = false;

    public constructor(origin: URL, private readonly timeoutMs: number) {
        this.socket = ApnsSession.openSocket(origin);
        this.session = connect(origin, {createConnection: (): Socket => this.socket});
        this.ready = new Promise<void>((resolve: () => void, reject: (error: Error) => void): void => {
            const fail: (error: Error) => void = (error: Error): void => {
                clearTimeout(timer);
                this.retire();
                reject(error);
            };
            const timer: NodeJS.Timeout = setTimeout((): void => {
                fail(new ApnsTimeoutError());
            }, this.timeoutMs);
            this.session.on('remoteSettings', (): void => {
                clearTimeout(timer);
                this.established = true;
                this.streamLimit = Math.max(1, this.session.remoteSettings.maxConcurrentStreams ?? Infinity);
                this.session.unref();
                resolve();
                this.wakeAll();
            });
            this.session.on('error', fail);
            this.session.on('close', (): void => fail(new Error('connection closed')));
            this.session.on('goaway', (): void => this.retire());
        });
    }

    public get isRetired(): boolean {
        return this.retired;
    }

    public takeStream(): boolean {
        if (this.retired || this.activeStreams >= this.streamLimit) {
            return false;
        }
        this.activeStreams += 1;
        return true;
    }

    public returnStream(): void {
        this.activeStreams -= 1;
        this.waiting.shift()?.();
    }

    public streamChange(): Promise<void> {
        if (this.retired) {
            return Promise.resolve();
        }
        return new Promise<void>((resolve: () => void): void => {
            this.waiting.push(resolve);
        });
    }

    public retire(): void {
        if (this.retired) {
            return;
        }
        this.retired = true;
        if (this.established) {
            this.session.close();
            setTimeout((): void => {
                this.socket.destroy();
            }, this.timeoutMs).unref();
        } else {
            this.socket.destroy();
        }
        this.wakeAll();
    }

    public exchange(request: ApnsRequest): Promise<ApnsResponse> {
        return new Promise<ApnsResponse>((
            resolve: (response: ApnsResponse) => void,
            reject: (error: Error) => void,
        ): void => {
            const stream: ClientHttp2Stream = this.session.request({
                ':method': 'POST',
                ':path': request.path,
                ...request.headers,
            });
            const chunks: Buffer[] = [];
            let status: number | null = null;
            const timer: NodeJS.Timeout = setTimeout((): void => {
                reject(new ApnsTimeoutError());
                stream.close(constants.NGHTTP2_CANCEL);
            }, this.timeoutMs);
            stream.on('response', (headers: IncomingHttpHeaders & IncomingHttpStatusHeader): void => {
                status = headers[':status'] ?? null;
            });
            stream.on('data', (chunk: Buffer): void => {
                chunks.push(chunk);
            });
            stream.on('error', (error: Error): void => {
                clearTimeout(timer);
                reject(error);
            });
            stream.on('close', (): void => {
                clearTimeout(timer);
                if (status === null || stream.rstCode !== constants.NGHTTP2_NO_ERROR) {
                    reject(new Error('stream closed without a complete response'));
                    return;
                }
                resolve({status, body: Buffer.concat(chunks).toString('utf8')});
            });
            stream.end(request.body);
        });
    }

    private static openSocket(origin: URL): Socket {
        if (origin.protocol === 'http:') {
            return connectTcp({host: origin.hostname, port: Number(origin.port || 80)});
        }
        return connectTls({
            host: origin.hostname,
            port: Number(origin.port || 443),
            servername: origin.hostname,
            ALPNProtocols: ['h2'],
        });
    }

    private wakeAll(): void {
        for (const wake of this.waiting.splice(0)) {
            wake();
        }
    }
}

export class ApnsConnection implements ApnsTransport {
    private readonly origin: URL;
    private current: ApnsSession | null = null;
    private closed: boolean = false;

    public constructor(origin: string, private readonly timeoutMs: number) {
        this.origin = new URL(origin);
    }

    public async post(request: ApnsRequest): Promise<ApnsResponse> {
        const session: ApnsSession = await this.sessionWithStream();
        try {
            const response: ApnsResponse = await session.exchange(request);
            if (response.status >= 500) {
                session.retire();
            }
            return response;
        } catch (error: unknown) {
            session.retire();
            throw error;
        } finally {
            session.returnStream();
        }
    }

    public close(): void {
        this.closed = true;
        this.current?.retire();
    }

    private async sessionWithStream(): Promise<ApnsSession> {
        let lostSessions: number = 0;
        while (!this.closed && lostSessions < MAXIMUM_LOST_SESSIONS) {
            if (this.current === null || this.current.isRetired) {
                this.current = new ApnsSession(this.origin, this.timeoutMs);
            }
            const session: ApnsSession = this.current;
            await session.ready;
            if (session.takeStream()) {
                return session;
            }
            await session.streamChange();
            if (session.isRetired) {
                lostSessions += 1;
            }
        }
        throw new Error('connection closed before the request was sent');
    }
}
