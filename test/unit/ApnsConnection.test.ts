import {createServer, Http2Server, IncomingHttpHeaders, ServerHttp2Session, ServerHttp2Stream} from 'node:http2';
import net, {AddressInfo, createServer as createTcpServer, Server, Socket} from 'node:net';
import {ApnsConnection, ApnsRequest, ApnsResponse} from '../../src/services/Push/ApnsConnection';

const TIMEOUT_MS: number = 300;

interface ReceivedRequest {
    method: string;
    path: string;
    topic: string;
    body: string;
    session: ServerHttp2Session;
    answer(status: number, body?: string): void;
}

class ApnsServer {
    public connections: number = 0;
    public onConnection: (session: ServerHttp2Session) => void = (): void => undefined;
    public onRequest: ((request: ReceivedRequest) => void) | null = null;
    private readonly server: Http2Server;
    private readonly sessions: ServerHttp2Session[] = [];
    private readonly unread: ReceivedRequest[] = [];
    private readonly readers: Array<(request: ReceivedRequest) => void> = [];

    public constructor(maxConcurrentStreams?: number) {
        this.server = createServer({settings: maxConcurrentStreams === undefined ? {} : {maxConcurrentStreams}});
        this.server.on('session', (session: ServerHttp2Session): void => {
            this.connections += 1;
            this.sessions.push(session);
            session.on('error', (): void => undefined);
            this.onConnection(session);
        });
        this.server.on('stream', (stream: ServerHttp2Stream, headers: IncomingHttpHeaders): void => this.receive(stream, headers));
    }

    public listen(port: number = 0): Promise<number> {
        return new Promise<number>((resolve: (port: number) => void): void => {
            this.server.listen(port, '127.0.0.1', (): void => resolve((this.server.address() as AddressInfo).port));
        });
    }

    public stop(): Promise<void> {
        this.sessions.splice(0).forEach((session: ServerHttp2Session): void => session.destroy());
        return new Promise<void>((resolve: () => void): void => {
            this.server.close((): void => resolve());
        });
    }

    public nextRequest(): Promise<ReceivedRequest> {
        const request: ReceivedRequest | undefined = this.unread.shift();
        if (request !== undefined) {
            return Promise.resolve(request);
        }
        return new Promise<ReceivedRequest>((resolve: (request: ReceivedRequest) => void): void => {
            this.readers.push(resolve);
        });
    }

    private receive(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): void {
        const chunks: Buffer[] = [];
        stream.on('error', (): void => undefined);
        stream.on('data', (chunk: Buffer): void => {
            chunks.push(chunk);
        });
        stream.on('end', (): void => this.hand({
            method: String(headers[':method']),
            path: String(headers[':path']),
            topic: String(headers['apns-topic']),
            body: Buffer.concat(chunks).toString('utf8'),
            session: stream.session as ServerHttp2Session,
            answer: (status: number, body: string = ''): void => {
                stream.respond({':status': status});
                stream.end(body);
            },
        }));
    }

    private hand(request: ReceivedRequest): void {
        if (this.onRequest !== null) {
            this.onRequest(request);
            return;
        }
        const reader: ((request: ReceivedRequest) => void) | undefined = this.readers.shift();
        if (reader === undefined) {
            this.unread.push(request);
            return;
        }
        reader(request);
    }
}

function requestTo(token: string): ApnsRequest {
    return {path: `/3/device/${token}`, headers: {'apns-topic': 'com.example.app'}, body: '{"aps":{}}'};
}

function statusesOf(responses: ApnsResponse[]): number[] {
    return responses.map((response: ApnsResponse): number => response.status);
}

function acceptAll(request: ReceivedRequest): void {
    request.answer(200);
}

describe('ApnsConnection', () => {
    let server: ApnsServer;
    let connection: ApnsConnection;
    let port: number;

    async function start(maxConcurrentStreams?: number): Promise<void> {
        server = new ApnsServer(maxConcurrentStreams);
        port = await server.listen();
        connection = new ApnsConnection(`http://127.0.0.1:${port}`, TIMEOUT_MS);
    }

    beforeEach(() => {
        jest.useFakeTimers({
            doNotFake: ['Date', 'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'],
        });
    });

    afterEach(async () => {
        connection.close();
        await server.stop();
        jest.useRealTimers();
    });

    it('sends the request as APNs expects it and returns the refusal with its reason', async () => {
        await start();
        const response: Promise<ApnsResponse> = connection.post(requestTo('aa11'));
        const received: ReceivedRequest = await server.nextRequest();
        received.answer(410, '{"reason":"Unregistered"}');

        expect(await response).toEqual({status: 410, body: '{"reason":"Unregistered"}'});
        expect(received).toMatchObject({method: 'POST', path: '/3/device/aa11', topic: 'com.example.app', body: '{"aps":{}}'});
    });

    it('does not open a connection per request, also when the server allows one stream at a time', async () => {
        await start(1);
        server.onRequest = acceptAll;
        const parallel: ApnsResponse[] = await Promise.all(['a1', 'a2', 'a3', 'a4'].map((token: string): Promise<ApnsResponse> => connection.post(requestTo(token))));
        await connection.post(requestTo('a5'));

        expect(statusesOf(parallel)).toEqual([200, 200, 200, 200]);
        expect(server.connections).toBe(1);
    });

    it('finishes the request in flight when the server says goodbye and sends the next one on a new connection', async () => {
        await start();
        const inFlight: Promise<ApnsResponse> = connection.post(requestTo('a1'));
        const received: ReceivedRequest = await server.nextRequest();
        received.session.goaway();
        received.answer(200);
        expect((await inFlight).status).toBe(200);

        server.onRequest = acceptAll;
        expect((await connection.post(requestTo('a2'))).status).toBe(200);
        expect(server.connections).toBe(2);
    });

    it('fails the request lost with its connection and delivers the next one', async () => {
        await start();
        const lost: Promise<void> = expect(connection.post(requestTo('a1'))).rejects.toThrow();
        (await server.nextRequest()).session.destroy();
        await lost;

        server.onRequest = acceptAll;
        expect((await connection.post(requestTo('a2'))).status).toBe(200);
    });

    it('leaves a connection on which a request hangs without breaking the other request on it', async () => {
        await start();
        const hanging: Promise<void> = expect(connection.post(requestTo('dead'))).rejects.toThrow('timeout');
        await server.nextRequest();
        jest.advanceTimersByTime(TIMEOUT_MS / 2);
        const slow: Promise<ApnsResponse> = connection.post(requestTo('a1'));
        const slowReceived: ReceivedRequest = await server.nextRequest();
        jest.advanceTimersByTime(TIMEOUT_MS / 2);
        await hanging;
        slowReceived.answer(200);
        expect((await slow).status).toBe(200);

        server.onRequest = acceptAll;
        await connection.post(requestTo('a2'));
        expect(server.connections).toBe(2);
    });

    it('reaches a server that comes back after a refused connection', async () => {
        await start();
        await server.stop();
        await expect(connection.post(requestTo('a1'))).rejects.toThrow('ECONNREFUSED');
        await server.listen(port);
        server.onRequest = acceptAll;

        expect((await connection.post(requestTo('a2'))).status).toBe(200);
    });

    it('times out when the other side accepts the connection and never speaks HTTP/2', async () => {
        await start();
        const silent: Server = createTcpServer();
        const accepted: Promise<Socket> = new Promise<Socket>((resolve: (socket: Socket) => void): void => {
            silent.once('connection', resolve);
        });
        await new Promise<void>((resolve: () => void): void => {
            silent.listen(0, '127.0.0.1', resolve);
        });
        const stuck: ApnsConnection = new ApnsConnection(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`, TIMEOUT_MS);
        const failure: Promise<void> = expect(stuck.post(requestTo('a1'))).rejects.toThrow('timeout');
        const socket: Socket = await accepted;
        jest.advanceTimersByTime(TIMEOUT_MS);
        await failure;

        socket.destroy();
        await new Promise<void>((resolve: () => void): void => {
            silent.close((): void => resolve());
        });
    });

    it('times out while the network drops the packets of a new connection, instead of waiting for the system to give up', async () => {
        await start();
        const socket: Socket = net.connect({host: 'unreachable.example.com', port: 80, lookup: (): void => undefined});
        const connectSpy: jest.SpyInstance = jest.spyOn(net, 'connect').mockReturnValue(socket);
        const failure: Promise<void> = expect(connection.post(requestTo('a1'))).rejects.toThrow('timeout');
        connectSpy.mockRestore();
        jest.advanceTimersByTime(TIMEOUT_MS);
        await failure;

        expect(socket.destroyed).toBe(true);
    });

    it('delivers the requests waiting for a stream when the one before them hangs', async () => {
        await start(1);
        const hanging: Promise<void> = expect(connection.post(requestTo('dead'))).rejects.toThrow('timeout');
        const waiting: Promise<ApnsResponse[]> = Promise.all(['a1', 'a2', 'a3'].map((token: string): Promise<ApnsResponse> => connection.post(requestTo(token))));
        await server.nextRequest();
        server.onRequest = acceptAll;
        jest.advanceTimersByTime(TIMEOUT_MS);
        await hanging;

        expect(statusesOf(await waiting)).toEqual([200, 200, 200]);
    });

    it('does not time out a request for the time it waited for a stream', async () => {
        await start(1);
        const responses: Promise<ApnsResponse[]> = Promise.all(['a1', 'a2', 'a3'].map((token: string): Promise<ApnsResponse> => connection.post(requestTo(token))));
        for (let index: number = 0; index < 3; index++) {
            const received: ReceivedRequest = await server.nextRequest();
            jest.advanceTimersByTime(TIMEOUT_MS - 1);
            received.answer(200);
        }

        expect(statusesOf(await responses)).toEqual([200, 200, 200]);
    });

    it('stops reconnecting to a server that says goodbye to every new connection', async () => {
        await start();
        server.onConnection = (session: ServerHttp2Session): void => session.goaway();

        await expect(connection.post(requestTo('a1'))).rejects.toThrow();
    });

    it('does not reconnect after close, but finishes the request already sent', async () => {
        await start(1);
        const sent: Promise<ApnsResponse> = connection.post(requestTo('a1'));
        const received: ReceivedRequest = await server.nextRequest();
        const waiting: Promise<void> = expect(connection.post(requestTo('a2'))).rejects.toThrow('closed');
        connection.close();
        await waiting;
        received.answer(200);

        expect((await sent).status).toBe(200);
        await expect(connection.post(requestTo('a3'))).rejects.toThrow('closed');
        expect(server.connections).toBe(1);
    });

    it('sends the next request on a new connection after a server error', async () => {
        await start();
        server.onRequest = (request: ReceivedRequest): void => request.answer(503, '{"reason":"Shutdown"}');
        await connection.post(requestTo('a1'));
        await connection.post(requestTo('a2'));

        expect(server.connections).toBe(2);
    });
});
