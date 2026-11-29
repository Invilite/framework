import http from "http";
import {AddressInfo} from "net";
import WebSocket from "ws";
import EventBus from "@invilite/eventbus";
import {Logger} from "@invilite/logger";
import SocketServer, {SocketUpgradeDecision} from "../../src/infrastructure/Server/SocketServer";
import {AuthService} from "../../src/services/AuthService";
import TokenBlacklistService from "../../src/services/TokenBlacklistService";
import {TOKEN_ACCOUNT_REVOKED_EVENT} from "../../src/types/interfaces/TokenAccountRevokedEvent";
import {TOKEN_SESSION_REVOKED_EVENT} from "../../src/types/interfaces/TokenSessionRevokedEvent";

const SIGNING_SECRET: string = 'socket-revocation-test-secret';
const ISSUER: string = 'socket-revocation-test';

interface Started {
    server: http.Server;
    socketServer: SocketServer;
    url: string;
}

interface OpenSocket {
    client: WebSocket;
    closed: Promise<number>;
}

class SilentLogger {
    public error(): void {}
    public notice(): void {}
    public info(): void {}
    public debug(): void {}
    public warning(): void {}
}

describe("SocketServer closes revoked connections", () => {
    const started: Started[] = [];
    const clients: WebSocket[] = [];
    let authService: AuthService;
    let eventBus: EventBus;
    let blacklist: TokenBlacklistService;

    beforeAll((): void => {
        process.env.COOKIE_SECRET = process.env.COOKIE_SECRET ?? 'test-cookie-secret';
    });

    beforeEach((): void => {
        authService = new AuthService('HS256', SIGNING_SECRET, SIGNING_SECRET, ISSUER);
        eventBus = new EventBus();
        blacklist = new TokenBlacklistService(new SilentLogger() as never, null, [], {maxTokenTtlSeconds: 3600, eventBus});
    });

    afterEach(async (): Promise<void> => {
        for (const client of clients.splice(0)) {
            client.terminate();
        }
        for (const {server, socketServer} of started.splice(0)) {
            socketServer.closeAllConnections();
            server.closeAllConnections();
            await new Promise<void>((resolve: () => void): void => {
                server.close((): void => resolve());
            });
        }
    });

    async function start(beforeUpgrade?: (request: http.IncomingMessage) => Promise<SocketUpgradeDecision>): Promise<Started> {
        const server: http.Server = http.createServer();
        const socketServer: SocketServer = new SocketServer(server, '/socket', new Logger(), authService, blacklist, {beforeUpgrade});
        await new Promise<void>((resolve: () => void): void => {
            server.listen(0, '127.0.0.1', resolve);
        });
        const run: Started = {server, socketServer, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/socket`};
        started.push(run);

        return run;
    }

    function token(userId: number, sessionId: number | null): Promise<string> {
        const payload: Record<string, unknown> = {role: null, locale: 'en', metadata: {userId, username: `user${userId}`}};
        if (sessionId !== null) {
            payload.sid = sessionId;
        }

        return authService.createToken(payload, String(userId), 3600, ['web']);
    }

    function open(url: string, accessToken: string | null): Promise<OpenSocket> {
        return new Promise<OpenSocket>((resolve: (socket: OpenSocket) => void, reject: (error: Error) => void): void => {
            const headers: Record<string, string> = accessToken ? {authorization: `Bearer ${accessToken}`} : {};
            const client: WebSocket = new WebSocket(url, {headers});
            clients.push(client);
            const closed: Promise<number> = new Promise<number>((resolveClose: (code: number) => void): void => {
                client.on('close', (code: number): void => resolveClose(code));
            });
            client.on('open', (): void => resolve({client, closed}));
            client.on('unexpected-response', (): void => reject(new Error('upgrade refused')));
            client.on('error', (): void => undefined);
        });
    }

    async function stillOpen(socket: OpenSocket): Promise<boolean> {
        await new Promise<void>((resolve: () => void): void => {
            setTimeout(resolve, 50);
        });

        return socket.client.readyState === WebSocket.OPEN;
    }

    it("closes a listener socket of the account with 4401 on token.account.revoked", async () => {
        const run: Started = await start();
        const socket: OpenSocket = await open(run.url, await token(7, 41));

        await blacklist.revokeAllForUser(7, [], new Date(Date.now() + 1000));

        await expect(socket.closed).resolves.toBe(4401);
    });

    it("keeps a socket whose token was issued after the revocation", async () => {
        const run: Started = await start();
        const socket: OpenSocket = await open(run.url, await token(7, 41));

        await blacklist.revokeAllForUser(7, [], new Date(Date.now() - 10_000));

        expect(await stillOpen(socket)).toBe(true);
    });

    it("closes only the socket of the revoked sid", async () => {
        const run: Started = await start();
        const revoked: OpenSocket = await open(run.url, await token(7, 41));
        const other: OpenSocket = await open(run.url, await token(7, 42));

        await blacklist.revokeSession(41, new Date(Date.now() + 3_600_000));

        await expect(revoked.closed).resolves.toBe(4401);
        expect(await stillOpen(other)).toBe(true);
    });

    it("never closes a guest socket", async () => {
        const run: Started = await start();
        const guest: OpenSocket = await open(run.url, null);

        await blacklist.revokeAllForUser(7, [41], new Date(Date.now() + 1000));

        expect(await stillOpen(guest)).toBe(true);
    });

    it("closes a socket whose revocation was recorded between the middleware and accept, before any connection listener", async () => {
        const run: Started = await start(async (): Promise<SocketUpgradeDecision> => {
            await blacklist.revokeAllForUser(7, [], new Date(Date.now() + 1000));
            return {accept: true};
        });
        const listener: jest.Mock = jest.fn();
        run.socketServer.on('connection', listener);

        const socket: OpenSocket = await open(run.url, await token(7, 41));

        await expect(socket.closed).resolves.toBe(4401);
        expect(listener).not.toHaveBeenCalled();
    });

    it("closes tokens without sid on account events", async () => {
        const run: Started = await start();
        const socket: OpenSocket = await open(run.url, await token(7, null));

        await blacklist.revokeAllForUser(7, [], new Date(Date.now() + 1000));

        await expect(socket.closed).resolves.toBe(4401);
    });

    it("listens on the blacklist's eventBus", async () => {
        await start();

        expect(eventBus.listenerCount(TOKEN_ACCOUNT_REVOKED_EVENT)).toBe(1);
        expect(eventBus.listenerCount(TOKEN_SESSION_REVOKED_EVENT)).toBe(1);
        expect(EventBus.getChannel().listenerCount(TOKEN_ACCOUNT_REVOKED_EVENT)).toBe(0);
    });

    it("stops listening in closeAllConnections", async () => {
        const run: Started = await start();

        run.socketServer.closeAllConnections();

        expect(eventBus.listenerCount(TOKEN_ACCOUNT_REVOKED_EVENT)).toBe(0);
        expect(eventBus.listenerCount(TOKEN_SESSION_REVOKED_EVENT)).toBe(0);
    });

    it("an upgrade under a zone with a browser token is rejected with 401, a zone token opens", async () => {
        const server: http.Server = http.createServer();
        const socketServer: SocketServer = new SocketServer(server, '/app/api/socket', new Logger(), authService, blacklist, {
            audience: ['web'],
            bearerZones: [{pathPrefix: '/app/api/', audience: ['mobile']}],
        });
        await new Promise<void>((resolve: () => void): void => {
            server.listen(0, '127.0.0.1', resolve);
        });
        started.push({server, socketServer, url: ''});
        const url: string = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/app/api/socket`;
        const mobileToken: string = await authService.createToken({role: null, locale: 'en', metadata: {userId: 7, username: 'user7'}, sid: 41}, '7', 3600, ['mobile']);

        const refused: number = await new Promise<number>((resolve: (status: number) => void): void => {
            const client: WebSocket = new WebSocket(url, {headers: {authorization: `Bearer ${'x'}`}});
            clients.push(client);
            client.on('unexpected-response', (_request: http.ClientRequest, response: http.IncomingMessage): void => resolve(response.statusCode ?? 0));
            client.on('error', (): void => undefined);
        });
        const browserToken: string = await token(7, 41);
        const browserRefused: number = await new Promise<number>((resolve: (status: number) => void): void => {
            const client: WebSocket = new WebSocket(url, {headers: {authorization: `Bearer ${browserToken}`}});
            clients.push(client);
            client.on('unexpected-response', (_request: http.ClientRequest, response: http.IncomingMessage): void => resolve(response.statusCode ?? 0));
            client.on('error', (): void => undefined);
        });
        const opened: OpenSocket = await open(url, mobileToken);

        expect(refused).toBe(401);
        expect(browserRefused).toBe(401);
        expect(opened.client.readyState).toBe(WebSocket.OPEN);
    });

    it("stops reading frames of a revoked socket at once", async () => {
        const run: Started = await start();
        const received: string[] = [];
        let serverSocket: WebSocket | null = null;
        run.socketServer.on('connection', (ws: WebSocket): void => {
            serverSocket = ws;
            ws.on('message', (data: Buffer): void => {
                received.push(data.toString());
            });
        });
        const socket: OpenSocket = await open(run.url, await token(7, 41));
        socket.client.send('before');
        await new Promise<void>((resolve: () => void): void => {
            setTimeout(resolve, 50);
        });

        await blacklist.revokeSession(41, new Date(Date.now() + 3_600_000));
        if (socket.client.readyState === WebSocket.OPEN) {
            socket.client.send('after');
        }
        await new Promise<void>((resolve: () => void): void => {
            setTimeout(resolve, 100);
        });

        expect((serverSocket as WebSocket | null)?.isPaused).toBe(true);
        expect(received).toEqual(['before']);
        await expect(socket.closed).resolves.toBe(4401);
    });

    it("the connection listener of an endpoint sees the 4401 close", async () => {
        const run: Started = await start();
        let hubForgot: (code: number) => void = (): void => undefined;
        const forgotten: Promise<number> = new Promise<number>((resolve: (code: number) => void): void => {
            hubForgot = resolve;
        });
        run.socketServer.on('connection', (ws: WebSocket): void => {
            ws.on('close', (code: number): void => hubForgot(code));
        });
        const socket: OpenSocket = await open(run.url, await token(7, 41));

        await blacklist.revokeSession(41, new Date(Date.now() + 3_600_000));

        await expect(socket.closed).resolves.toBe(4401);
        await expect(forgotten).resolves.toBe(4401);
    });
});
