import {Response} from "express";
import ApiResponse from "../../../models/response/ApiResponse";

export interface BearerZone {
    pathPrefix: string;
    audience: string[];
}

export type BearerTokenFailure = 'token_expired' | 'token_invalid' | 'token_revoked';

const ZONE_ERROR_MESSAGES: Record<string, string> = {
    authentication_required: 'Authentication required.',
    token_expired: 'The access token has expired.',
    token_invalid: 'The access token is invalid.',
    token_revoked: 'The access token was revoked.',
    not_found: 'Not found.',
    method_not_allowed: 'Method not allowed.',
    payload_too_large: 'Payload too large.',
    bad_request: 'Bad request.',
};

export function matchBearerZone(zones: BearerZone[], path: string): BearerZone | null {
    const comparablePath: string = path.toLowerCase();
    for (const zone of zones) {
        const lowerPrefix: string = zone.pathPrefix.toLowerCase();
        const prefix: string = lowerPrefix.endsWith('/') ? lowerPrefix.slice(0, -1) : lowerPrefix;
        if (comparablePath === prefix || comparablePath.startsWith(`${prefix}/`)) {
            return zone;
        }
    }

    return null;
}

export function bearerTokenOf(authorization: string | undefined): string | null {
    const match: RegExpMatchArray | null = /^bearer\s+(\S+)\s*$/i.exec(authorization ?? '');

    return match ? match[1] : null;
}

export function bearerZoneErrorCode(status: number): string {
    switch (status) {
        case 404:
            return 'not_found';
        case 403:
            return 'forbidden';
        case 405:
            return 'method_not_allowed';
        case 413:
            return 'payload_too_large';
        default:
            return status >= 500 ? 'internal_error' : 'bad_request';
    }
}

export function sendBearerZoneError(response: Response, status: number, errorCode: string, requestId: string | undefined, message?: string): void {
    const apiResponse: ApiResponse = new ApiResponse(1, requestId);
    apiResponse.addError({
        message: message ?? ZONE_ERROR_MESSAGES[errorCode] ?? 'Request failed.',
        details: null,
        errorCode,
    }).setSuccess(false).setStatusCode(status);

    if (status === 401) {
        response.setHeader('WWW-Authenticate', errorCode === 'authentication_required' ? 'Bearer' : 'Bearer error="invalid_token"');
    }
    if (!response.getHeader('Cache-Control')) {
        response.setHeader('Cache-Control', 'private, no-store');
    }
    response.status(status).type('application/json').end(apiResponse.getData());
}

export class BearerZoneRouteError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = 'BearerZoneRouteError';
    }
}
