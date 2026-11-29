import http from "http";
import path from "path";
import {AddressInfo} from "net";
import {Logger} from "@invilite/logger";
import WebServer from "../../src/infrastructure/Server/WebServer";
import {WebServerOptions} from "../../src/infrastructure/Server/WebServerOptions";
import {AuthService} from "../../src/services/AuthService";

const SIGNING_SECRET: string = 'bearer-zones-test-secret';
const ISSUER: string = 'bearer-zones-test';

interface Answer {
    status: number;
    headers: http.IncomingHttpHeaders;
    text: string;
}

function send(port: number, method: string, requestPath: string, body: string | null = null, headers: Record<string, string> = {}): Promise<Answer> {
    return new Promise<Answer>((resolve: (answer: Answer) => void, reject: (error: Error) => void): void => {
        const request: http.ClientRequest = http.request({host: '127.0.0.1', port, path: requestPath, method, headers}, (response: http.IncomingMessage): void => {
            let text: string = '';
            response.on('data', (chunk: Buffer): void => {
                text += chunk.toString('utf8');
            });
            response.on('end', (): void => resolve({status: response.statusCode ?? 0, headers: response.headers, text}));
        });
        request.on('error', reject);
        request.end(body ?? undefined);
    });
}

function errorCodeOf(answer: Answer): string | undefined {
    return (JSON.parse(answer.text) as {errors?: Array<{errorCode?: string}>}).errors?.[0]?.errorCode;
}

describe('WebServer Bearer zones', () => {
    const servers: http.Server[] = [];
    let authService: AuthService;

    beforeAll((): void => {
        process.env.COOKIE_SECRET = process.env.COOKIE_SECRET ?? 'test-cookie-secret';
        process.env.HOST_NAME = process.env.HOST_NAME ?? 'http://localhost';
    });

    beforeEach((): void => {
        authService = new AuthService('HS256', SIGNING_SECRET, SIGNING_SECRET, ISSUER);
    });

    afterEach(async (): Promise<void> => {
        for (const server of servers.splice(0)) {
            server.closeAllConnections();
            await new Promise<void>((resolve: () => void): void => {
                server.close((): void => resolve());
            });
        }
    });

    async function start(extraOptions: Partial<WebServerOptions> = {}): Promise<number> {
        const options: WebServerOptions = {
            trustProxy: false,
            controllersPath: path.resolve(__dirname, 'fixtures/bearer-zones'),
            bearerZones: [{pathPrefix: '/app/api/', audience: ['mobile']}],
            ...extraOptions,
        };
        const webServer: WebServer = new WebServer(new Logger(), options, authService);
        const server: http.Server = await webServer.listen(0);
        servers.push(server);

        return (server.address() as AddressInfo).port;
    }

    function mobileToken(): Promise<string> {
        return authService.createToken({role: null, locale: 'en', metadata: {userId: 7, username: 'anna'}, sid: 41}, '7', 3600, ['mobile']);
    }

    it('@RequiresAuth without a token answers 401 authentication_required instead of a redirect', async (): Promise<void> => {
        const port: number = await start();

        const answer: Answer = await send(port, 'GET', '/app/api/v1/private');

        expect(answer.status).toBe(401);
        expect(errorCodeOf(answer)).toBe('authentication_required');
        expect(answer.headers['www-authenticate']).toBe('Bearer');
        expect(answer.headers['content-type']).toContain('application/json');
        expect(answer.headers['cache-control']).toBe('private, no-store');
    });

    it('a valid zone token opens a @RequiresAuth route', async (): Promise<void> => {
        const port: number = await start();

        const answer: Answer = await send(port, 'GET', '/app/api/v1/private', null, {authorization: `Bearer ${await mobileToken()}`});

        expect(answer.status).toBe(200);
        expect(JSON.parse(answer.text)).toEqual({userId: 7});
    });

    it('404, 405, a broken JSON body and a 500 inside a zone are ApiResponse with errorCode', async (): Promise<void> => {
        const port: number = await start();

        const missing: Answer = await send(port, 'GET', '/app/api/v1/missing');
        const wrongMethod: Answer = await send(port, 'DELETE', '/app/api/v1/public');
        const brokenBody: Answer = await send(port, 'POST', '/app/api/v1/echo', '{"broken":', {'content-type': 'application/json'});
        const failure: Answer = await send(port, 'GET', '/app/api/v1/boom');

        expect([missing.status, errorCodeOf(missing)]).toEqual([404, 'not_found']);
        expect([wrongMethod.status, errorCodeOf(wrongMethod)]).toEqual([405, 'method_not_allowed']);
        expect([brokenBody.status, errorCodeOf(brokenBody)]).toEqual([400, 'bad_request']);
        expect([failure.status, errorCodeOf(failure)]).toEqual([500, 'internal_error']);
        for (const answer of [missing, wrongMethod, brokenBody, failure]) {
            expect(answer.headers['cache-control']).toBe('private, no-store');
            expect(JSON.parse(answer.text).status).toEqual({success: false, code: answer.status});
        }
    });

    it('a zone path in another letter case is still the zone', async (): Promise<void> => {
        const port: number = await start();

        const privateRoute: Answer = await send(port, 'GET', '/APP/API/v1/private');
        const missing: Answer = await send(port, 'GET', '/App/Api/v1/missing');

        expect([privateRoute.status, errorCodeOf(privateRoute)]).toEqual([401, 'authentication_required']);
        expect([missing.status, errorCodeOf(missing)]).toEqual([404, 'not_found']);
    });

    it('a @Render route under a zone prefix fails the start', (): void => {
        expect((): WebServer => new WebServer(new Logger(), {
            trustProxy: false,
            controllersPath: path.resolve(__dirname, 'fixtures/bearer-zones-render'),
            bearerZones: [{pathPrefix: '/app/api/', audience: ['mobile']}],
        }, authService)).toThrow('renders a page under the Bearer zone');
    });

    it('outside zones the redirect and the plain 404 stay', async (): Promise<void> => {
        const port: number = await start();

        const redirect: Answer = await send(port, 'GET', '/page/private');
        const missing: Answer = await send(port, 'GET', '/page/missing');

        expect(redirect.status).toBe(302);
        expect(redirect.headers.location).toBe('/user/login?redirect=%2Fpage%2Fprivate');
        expect(missing.status).toBe(404);
        expect(missing.text).toBe('Not Found');
    });
});
