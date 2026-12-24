import {createServer, Http2Server, IncomingHttpHeaders, ServerHttp2Session, ServerHttp2Stream} from 'node:http2';
import net, {AddressInfo, createServer as createTcpServer, Server, Socket} from 'node:net';
import {ApnsConnection, ApnsRequest, ApnsResponse} from '../../src/services/Push/ApnsConnection';

type StreamHandler = (stream: ServerHttp2Stream, headers: IncomingHttpHeaders, body: string) => void;

const request: ApnsRequest = {path: '/3/device/aa11', headers: {'apns-topic': 'com.example.app'}, body: '{"aps":{}}'};

function answer(stream: ServerHttp2Stream, status: number, body: string = ''): void {
    stream.respond({':status': status});
    stream.end(body);
}

describe('ApnsConnection', () => {
    let server: Http2Server;
    let connection: ApnsConnection;
    let sessions: ServerHttp2Session[];
    let handler: StreamHandler;

    async function start(maxConcurrentStreams?: number): Promise<void> {
        server = createServer({settings: maxConcurrentStreams === undefined ? {} : {maxConcurrentStreams}});
        server.on('session', (session: ServerHttp2Session): void => {
            sessions.push(session);
            session.on('error', (): void => undefined);
        });
        server.on('stream', (stream: ServerHttp2Stream, headers: IncomingHttpHeaders): void => {
            const chunks: Buffer[] = [];
            stream.on('error', (): void => undefined);
            stream.on('data', (chunk: Buffer): void => {
                chunks.push(chunk);
            });
            stream.on('end', (): void => handler(stream, headers, Buffer.concat(chunks).toString('utf8')));
        });
        await new Promise<void>((resolve: () => void): void => {
            server.listen(0, '127.0.0.1', resolve);
        });
        connection = new ApnsConnection(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 300);
    }

    beforeEach(() => {
        sessions = [];
        handler = (stream: ServerHttp2Stream): void => answer(stream, 200);
    });

    afterEach(async () => {
        connection.close();
        sessions.forEach((session: ServerHttp2Session): void => session.destroy());
        await new Promise<void>((resolve: () => void): void => {
            server.close((): void => resolve());
        });
    });

    it('delivers the request and returns the refusal body', async () => {
        await start();
        let received: string = '';
        handler = (stream: ServerHttp2Stream, headers: IncomingHttpHeaders, body: string): void => {
            received = `${String(headers[':method'])} ${String(headers[':path'])} ${String(headers['apns-topic'])} ${body}`;
            answer(stream, 410, '{"reason":"Unregistered"}');
        };

        expect(await connection.post(request)).toEqual({status: 410, body: '{"reason":"Unregistered"}'});
        expect(received).toBe('POST /3/device/aa11 com.example.app {"aps":{}}');
    });

    it('keeps one connection for parallel and later requests, also when the server allows one stream', async () => {
        await start(1);
        const responses: ApnsResponse[] = await Promise.all([1, 2, 3, 4].map((): Promise<ApnsResponse> => connection.post(request)));
        await connection.post(request);

        expect(responses.map((response: ApnsResponse): number => response.status)).toEqual([200, 200, 200, 200]);
        expect(sessions).toHaveLength(1);
    });

    it('opens a new connection after the server says goodbye', async () => {
        await start();
        await connection.post(request);
        const closed: Promise<void> = new Promise<void>((resolve: () => void): void => {
            sessions[0].once('close', resolve);
        });
        sessions[0].goaway();
        await closed;

        expect((await connection.post(request)).status).toBe(200);
        expect(sessions).toHaveLength(2);
    });

    it('fails the request lost with its connection and recovers on the next one', async () => {
        await start();
        handler = (): void => sessions[0].destroy();
        await expect(connection.post(request)).rejects.toThrow();
        handler = (stream: ServerHttp2Stream): void => answer(stream, 200);

        expect((await connection.post(request)).status).toBe(200);
    });

    it('does not reuse a connection on which a request timed out, and lets its other requests finish', async () => {
        await start();
        handler = (stream: ServerHttp2Stream, headers: IncomingHttpHeaders): void => {
            if (headers[':path'] === '/3/device/dead') {
                return;
            }
            setTimeout((): void => answer(stream, 200), 200);
        };
        const silent: Promise<ApnsResponse> = connection.post({...request, path: '/3/device/dead'});
        const silentFailure: Promise<void> = expect(silent).rejects.toThrow('timeout');
        await new Promise<void>((resolve: () => void): void => {
            setTimeout(resolve, 200);
        });
        const slow: Promise<ApnsResponse> = connection.post(request);
        await silentFailure;

        expect((await slow).status).toBe(200);
        expect((await connection.post(request)).status).toBe(200);
        expect(sessions).toHaveLength(2);
    });

    it('reaches a server that started after a refused connection', async () => {
        await start();
        const port: number = (server.address() as AddressInfo).port;
        await new Promise<void>((resolve: () => void): void => {
            server.close((): void => resolve());
        });
        await expect(connection.post(request)).rejects.toThrow('ECONNREFUSED');
        await new Promise<void>((resolve: () => void): void => {
            server.listen(port, '127.0.0.1', resolve);
        });

        expect((await connection.post(request)).status).toBe(200);
    });

    it('times out when the other side accepts the connection and stays silent', async () => {
        await start();
        const sockets: Socket[] = [];
        const silent: Server = createTcpServer((socket: Socket): void => {
            sockets.push(socket.resume());
        });
        await new Promise<void>((resolve: () => void): void => {
            silent.listen(0, '127.0.0.1', resolve);
        });
        const stuck: ApnsConnection = new ApnsConnection(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`, 100);

        await expect(stuck.post(request)).rejects.toThrow('timeout');
        await expect(stuck.post(request)).rejects.toThrow('timeout');
        expect(sockets).toHaveLength(2);
        await new Promise<void>((resolve: () => void): void => {
            silent.close((): void => resolve());
        });
    });

    it('times out while the network drops the packets of a new connection', async () => {
        await start();
        const socket: Socket = net.connect({host: 'unreachable.example.com', port: 80, lookup: (): void => undefined});
        const connectSpy: jest.SpyInstance = jest.spyOn(net, 'connect').mockReturnValue(socket);
        const startedAtMs: number = Date.now();
        try {
            await expect(connection.post(request)).rejects.toThrow('timeout');
        } finally {
            connectSpy.mockRestore();
        }

        expect(Date.now() - startedAtMs).toBeLessThan(1000);
        expect(socket.destroyed).toBe(true);
    });

    it('delivers requests waiting for a stream when the one before them hangs', async () => {
        await start(1);
        handler = (stream: ServerHttp2Stream, headers: IncomingHttpHeaders): void => {
            if (headers[':path'] !== '/3/device/dead') {
                answer(stream, 200);
            }
        };
        const hanging: Promise<void> = expect(connection.post({...request, path: '/3/device/dead'})).rejects.toThrow('timeout');
        const waiting: Promise<ApnsResponse>[] = [1, 2, 3].map((): Promise<ApnsResponse> => connection.post(request));
        await hanging;

        expect((await Promise.all(waiting)).map((response: ApnsResponse): number => response.status)).toEqual([200, 200, 200]);
    });

    it('does not count the time spent waiting for a stream as a timeout', async () => {
        await start(1);
        let received: number = 0;
        handler = (stream: ServerHttp2Stream): void => {
            received += 1;
            setTimeout((): void => answer(stream, 200), 100);
        };
        const responses: ApnsResponse[] = await Promise.all([1, 2, 3, 4, 5, 6].map((): Promise<ApnsResponse> => connection.post(request)));

        expect(responses.map((response: ApnsResponse): number => response.status)).toEqual([200, 200, 200, 200, 200, 200]);
        expect(received).toBe(6);
        expect(sessions).toHaveLength(1);
    });

    it('stops reconnecting when the server says goodbye to every new connection', async () => {
        await start();
        server.on('session', (session: ServerHttp2Session): void => session.goaway());

        await expect(connection.post(request)).rejects.toThrow();
        expect(sessions.length).toBeLessThanOrEqual(3);
    });

    it('does not come back after close, neither for waiting requests nor for new ones', async () => {
        await start(1);
        handler = (stream: ServerHttp2Stream): void => {
            setTimeout((): void => answer(stream, 200), 50);
        };
        await connection.post(request);
        const running: Promise<ApnsResponse> = connection.post(request);
        const waiting: Promise<void> = expect(connection.post(request)).rejects.toThrow('closed');
        await new Promise<void>((resolve: () => void): void => {
            setTimeout(resolve, 20);
        });
        connection.close();
        await waiting;

        expect((await running).status).toBe(200);
        await expect(connection.post(request)).rejects.toThrow('closed');
        expect(sessions).toHaveLength(1);
    });

    it('leaves a connection whose server answered with an error of its own', async () => {
        await start();
        handler = (stream: ServerHttp2Stream): void => answer(stream, 503, '{"reason":"Shutdown"}');
        await connection.post(request);
        await connection.post(request);

        expect(sessions).toHaveLength(2);
    });
});
