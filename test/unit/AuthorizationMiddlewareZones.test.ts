import {NextFunction, Request, Response} from "express";
import EventBus from "@invilite/eventbus";
import {AuthorizationMiddleware} from "../../src/infrastructure/Server/http/middleware/AuthorizationMiddleware";
import {AuthService} from "../../src/services/AuthService";
import TokenBlacklistService from "../../src/services/TokenBlacklistService";
import {ExtendedRequest} from "../../src/models/ExtendedRequest";
import {UnauthorizedError} from "../../src/errors/ApplicationError/HttpError";

const ISSUER: string = 'https://example.com';
const ZONE: {pathPrefix: string; audience: string[]} = {pathPrefix: '/app/api/', audience: ['mobile']};

interface FakeResponse {
    locals: Record<string, unknown>;
    headers: Record<string, string>;
    statusCode: number | null;
    body: string | null;
    status: (code: number) => FakeResponse;
    type: (contentType: string) => FakeResponse;
    end: (body: Buffer | string) => void;
    setHeader: (name: string, value: string) => void;
    getHeader: (name: string) => string | undefined;
}

function zoneRequest(path: string, token: string | null, cookieToken: string | null = null): Request {
    return {
        path,
        url: path,
        headers: token ? {authorization: `Bearer ${token}`} : {},
        query: {},
        originalUrl: path,
        signedCookies: cookieToken ? {accessToken: cookieToken} : {},
    } as unknown as Request;
}

function upgradeRequest(url: string, token: string): Request {
    return {url, headers: {authorization: `Bearer ${token}`}, signedCookies: {}} as unknown as Request;
}

function fakeResponse(): FakeResponse {
    const response: FakeResponse = {
        locals: {},
        headers: {},
        statusCode: null,
        body: null,
        status: (code: number): FakeResponse => {
            response.statusCode = code;
            return response;
        },
        type: (): FakeResponse => response,
        end: (body: Buffer | string): void => {
            response.body = body.toString();
        },
        setHeader: (name: string, value: string): void => {
            response.headers[name.toLowerCase()] = value;
        },
        getHeader: (name: string): string | undefined => response.headers[name.toLowerCase()],
    };

    return response;
}

function errorCodeOf(response: FakeResponse): string | undefined {
    return (JSON.parse(response.body ?? '{}') as {errors?: Array<{errorCode?: string}>}).errors?.[0]?.errorCode;
}

describe('AuthorizationMiddleware - Bearer zones', () => {
    let authService: AuthService;
    let blacklist: TokenBlacklistService;

    beforeEach((): void => {
        authService = new AuthService('HS256', 'unit-test-secret', 'unit-test-secret', ISSUER);
        blacklist = new TokenBlacklistService({error: jest.fn(), notice: jest.fn(), info: jest.fn(), debug: jest.fn(), warning: jest.fn()} as never, null, [], {maxTokenTtlSeconds: 86400, eventBus: new EventBus()});
    });

    function middleware(): (request: Request, response: Response, next: NextFunction) => Promise<void> {
        return AuthorizationMiddleware(authService, {audience: ['web'], tokenBlacklist: blacklist, bearerZones: [ZONE]});
    }

    function token(audience: string[], sessionId: number | null, expiresIn: number = 3600): Promise<string> {
        const payload: Record<string, unknown> = {role: null, locale: 'en', metadata: {userId: 7, username: 'anna'}};
        if (sessionId !== null) {
            payload.sid = sessionId;
        }

        return authService.createToken(payload, '7', expiresIn, audience);
    }

    async function run(request: Request): Promise<{response: FakeResponse; next: jest.Mock}> {
        const response: FakeResponse = fakeResponse();
        const next: jest.Mock = jest.fn();
        await middleware()(request, response as unknown as Response, next);

        return {response, next};
    }

    it('a valid zone token authorizes the request', async (): Promise<void> => {
        const request: Request = zoneRequest('/app/api/v1/me', await token(['mobile'], 41));

        const {next}: {response: FakeResponse; next: jest.Mock} = await run(request);

        expect(next).toHaveBeenCalled();
        expect((request as ExtendedRequest).auth?.sid).toBe(41);
    });

    it('a browser token under a zone is 401 token_invalid', async (): Promise<void> => {
        const {response, next}: {response: FakeResponse; next: jest.Mock} = await run(zoneRequest('/app/api/v1/me', await token(['web'], 41)));

        expect(next).not.toHaveBeenCalled();
        expect(response.statusCode).toBe(401);
        expect(errorCodeOf(response)).toBe('token_invalid');
        expect(response.headers['www-authenticate']).toBe('Bearer error="invalid_token"');
        expect(response.headers['cache-control']).toBe('private, no-store');
    });

    it('an expired token on a public zone route is 401 token_expired', async (): Promise<void> => {
        const {response}: {response: FakeResponse; next: jest.Mock} = await run(zoneRequest('/app/api/v1/feed', await token(['mobile'], 41, -60)));

        expect(response.statusCode).toBe(401);
        expect(errorCodeOf(response)).toBe('token_expired');
    });

    it('a revoked session token is 401 token_revoked', async (): Promise<void> => {
        await blacklist.revokeSession(41, new Date(Date.now() + 3_600_000));

        const {response}: {response: FakeResponse; next: jest.Mock} = await run(zoneRequest('/app/api/v1/me', await token(['mobile'], 41)));

        expect(response.statusCode).toBe(401);
        expect(errorCodeOf(response)).toBe('token_revoked');
    });

    it('a token without sid is 401 token_invalid', async (): Promise<void> => {
        const {response}: {response: FakeResponse; next: jest.Mock} = await run(zoneRequest('/app/api/v1/me', await token(['mobile'], null)));

        expect(response.statusCode).toBe(401);
        expect(errorCodeOf(response)).toBe('token_invalid');
    });

    it('no header under a zone is an anonymous request', async (): Promise<void> => {
        const request: Request = zoneRequest('/app/api/v1/feed', null);

        const {next}: {response: FakeResponse; next: jest.Mock} = await run(request);

        expect(next).toHaveBeenCalled();
        expect((request as ExtendedRequest).auth).toBeUndefined();
    });

    it('ignores cookies inside a zone', async (): Promise<void> => {
        const request: Request = zoneRequest('/app/api/v1/me', null, await token(['mobile'], 41));

        const {next}: {response: FakeResponse; next: jest.Mock} = await run(request);

        expect(next).toHaveBeenCalled();
        expect((request as ExtendedRequest).auth).toBeUndefined();
    });

    it('the zone prefix matches its own path without the trailing slash and nothing else', async (): Promise<void> => {
        const outside: Request = zoneRequest('/app/apis/me', await token(['mobile'], 41));
        const exact: {response: FakeResponse; next: jest.Mock} = await run(zoneRequest('/app/api', await token(['web'], 41)));

        const outsideResult: {response: FakeResponse; next: jest.Mock} = await run(outside);

        expect(exact.response.statusCode).toBe(401);
        expect(outsideResult.next).toHaveBeenCalled();
        expect((outside as ExtendedRequest).auth).toBeUndefined();
    });

    it('matches the zone whatever the letter case of the path, so cookies cannot reach a zone route', async (): Promise<void> => {
        const upperCase: Request = zoneRequest('/APP/API/v1/me', null, await token(['web'], 41));
        const browserToken: {response: FakeResponse; next: jest.Mock} = await run(zoneRequest('/App/Api/v1/me', await token(['web'], 41)));

        await run(upperCase);

        expect((upperCase as ExtendedRequest).auth).toBeUndefined();
        expect(browserToken.response.statusCode).toBe(401);
    });

    it('reads the Bearer scheme whatever its letter case and rejects other schemes', async (): Promise<void> => {
        const lowerCase: Request = zoneRequest('/app/api/v1/me', null);
        lowerCase.headers.authorization = `bearer ${await token(['mobile'], 41)}`;
        const basic: Request = zoneRequest('/app/api/v1/me', null);
        basic.headers.authorization = 'Basic YW5uYTpzZWNyZXQ=';

        await run(lowerCase);
        const basicResult: {response: FakeResponse; next: jest.Mock} = await run(basic);

        expect((lowerCase as ExtendedRequest).auth?.sid).toBe(41);
        expect(basicResult.response.statusCode).toBe(401);
        expect(errorCodeOf(basicResult.response)).toBe('token_invalid');
    });

    it('outside zones a mobile token is anonymous and a web token works', async (): Promise<void> => {
        const mobileRequest: Request = zoneRequest('/page', await token(['mobile'], 41));
        const webRequest: Request = zoneRequest('/page', await token(['web'], 41));

        await run(mobileRequest);
        await run(webRequest);

        expect((mobileRequest as ExtendedRequest).auth).toBeUndefined();
        expect((webRequest as ExtendedRequest).auth?.sid).toBe(41);
    });

    it('an upgrade under a zone with a failed token throws UnauthorizedError instead of answering', async (): Promise<void> => {
        const response: {locals: Record<string, unknown>; setHeader: jest.Mock} = {locals: {}, setHeader: jest.fn()};

        await expect(middleware()(upgradeRequest('/app/api/v1/socket', await token(['web'], 41)), response as unknown as Response, jest.fn()))
            .rejects.toBeInstanceOf(UnauthorizedError);
    });
});
