import http from "http";
import path from "path";
import {AddressInfo} from "net";
import {NextFunction, Request, RequestHandler, Response} from "express";
import {Logger} from "@invilite/logger";
import WebServer from "../../src/infrastructure/Server/WebServer";
import {WebServerOptions} from "../../src/infrastructure/Server/WebServerOptions";
import {AuthService} from "../../src/services/AuthService";
import {ExtendedRequest} from "../../src/models/ExtendedRequest";

const SIGNING_SECRET: string = 'authenticated-middlewares-test-secret';

interface StartedServer {
    server: http.Server;
    port: number;
    authService: AuthService;
}

interface AuthenticatedMiddlewaresBody {
    authenticatedValue?: string | null;
    plainMiddlewareSawAuth?: boolean | null;
    authenticatedMiddlewareSawAuth?: boolean | null;
    authenticatedOrder?: string[] | null;
}

interface JsonResult {
    status: number;
    body: AuthenticatedMiddlewaresBody | null;
}

async function startServer(extraOptions: Partial<WebServerOptions>): Promise<StartedServer> {
    const authService: AuthService = new AuthService('HS256', SIGNING_SECRET, SIGNING_SECRET, 'authenticated-middlewares-test');
    const options: WebServerOptions = {
        trustProxy: false,
        controllersPath: path.resolve(__dirname, 'fixtures/authenticated-middlewares'),
        ...extraOptions,
    };
    const webServer: WebServer = new WebServer(new Logger(), options, authService);
    const server: http.Server = await webServer.listen(0);

    return {server, port: (server.address() as AddressInfo).port, authService};
}

function getJson(port: number, requestPath: string, token?: string): Promise<JsonResult> {
    return new Promise<JsonResult>((resolve, reject): void => {
        const headers: Record<string, string> = token ? {authorization: `Bearer ${token}`} : {};
        const request: http.ClientRequest = http.request({host: '127.0.0.1', port, path: requestPath, method: 'GET', headers}, (response: http.IncomingMessage): void => {
            let text: string = '';
            response.on('data', (chunk: Buffer): void => {
                text += chunk.toString('utf8');
            });
            response.on('end', (): void => resolve({status: response.statusCode ?? 0, body: text.length ? JSON.parse(text) as AuthenticatedMiddlewaresBody : null}));
        });
        request.on('error', reject);
        request.end();
    });
}

describe('WebServer authenticatedMiddlewares', () => {
    const servers: http.Server[] = [];

    beforeAll((): void => {
        process.env.COOKIE_SECRET = process.env.COOKIE_SECRET ?? 'test-cookie-secret';
        process.env.HOST_NAME = process.env.HOST_NAME ?? 'http://localhost';
    });

    afterEach(async (): Promise<void> => {
        const stoppedServers: http.Server[] = servers.splice(0);
        for (const server of stoppedServers) {
            server.closeAllConnections();
            await new Promise<void>((resolve: () => void): void => {
                server.close((): void => resolve());
            });
        }
    });

    it('an authenticated middleware sees request.auth and runs before the controller', async (): Promise<void> => {
        const authenticatedMiddleware: RequestHandler = (request: Request, response: Response, next: NextFunction): void => {
            response.locals.authenticatedValue = (request as ExtendedRequest).auth?.metadata?.username;
            response.locals.authenticatedMiddlewareSawAuth = Boolean((request as ExtendedRequest).auth);
            next();
        };
        const {server, port, authService}: StartedServer = await startServer({authenticatedMiddlewares: [authenticatedMiddleware]});
        servers.push(server);
        const token: string = await authService.createToken({metadata: {username: 'alice', userId: 1}}, '1', 3600, ['web']);

        const {status, body}: JsonResult = await getJson(port, '/authenticated-middlewares/', token);

        expect(status).toBe(200);
        expect(body).toEqual({
            authenticatedValue: 'alice',
            plainMiddlewareSawAuth: null,
            authenticatedMiddlewareSawAuth: true,
        });
    });

    it('a middleware from the middlewares option does not see request.auth', async (): Promise<void> => {
        const plainMiddleware: RequestHandler = (request: Request, response: Response, next: NextFunction): void => {
            response.locals.plainMiddlewareSawAuth = Boolean((request as ExtendedRequest).auth);
            next();
        };
        const {server, port, authService}: StartedServer = await startServer({middlewares: [plainMiddleware]});
        servers.push(server);
        const token: string = await authService.createToken({metadata: {username: 'alice', userId: 1}}, '1', 3600, ['web']);

        const {status, body}: JsonResult = await getJson(port, '/authenticated-middlewares/', token);

        expect(status).toBe(200);
        expect(body).toEqual({
            authenticatedValue: null,
            plainMiddlewareSawAuth: false,
            authenticatedMiddlewareSawAuth: null,
        });
    });

    it('next(error) from an authenticated middleware answers 500', async (): Promise<void> => {
        const failingMiddleware: RequestHandler = (_request: Request, _response: Response, next: NextFunction): void => {
            next(new Error('authenticated middleware failure'));
        };
        const {server, port, authService}: StartedServer = await startServer({authenticatedMiddlewares: [failingMiddleware]});
        servers.push(server);
        const token: string = await authService.createToken({metadata: {username: 'alice', userId: 1}}, '1', 3600, ['web']);

        const {status}: JsonResult = await getJson(port, '/authenticated-middlewares/', token);

        expect(status).toBe(500);
    });

    it('runs authenticated middlewares in array order', async (): Promise<void> => {
        const firstMiddleware: RequestHandler = (_request: Request, response: Response, next: NextFunction): void => {
            const order: string[] = response.locals.authenticatedOrder ?? [];
            order.push('first');
            response.locals.authenticatedOrder = order;
            next();
        };
        const secondMiddleware: RequestHandler = (_request: Request, response: Response, next: NextFunction): void => {
            const order: string[] = response.locals.authenticatedOrder ?? [];
            order.push('second');
            response.locals.authenticatedOrder = order;
            next();
        };
        const {server, port, authService}: StartedServer = await startServer({authenticatedMiddlewares: [firstMiddleware, secondMiddleware]});
        servers.push(server);
        const token: string = await authService.createToken({metadata: {username: 'alice', userId: 1}}, '1', 3600, ['web']);

        const {status, body}: JsonResult = await getJson(port, '/authenticated-middlewares/order', token);

        expect(status).toBe(200);
        expect(body).toEqual({authenticatedOrder: ['first', 'second']});
    });
});
