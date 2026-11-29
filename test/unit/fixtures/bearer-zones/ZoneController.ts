import {Request, Response} from "express";
import {Controller, Get, Post, RequiresAuth} from "../../../../src/decorators/WebServer";
import {AbstractController} from "../../../../src/controllers/AbstractController";
import {ExtendedRequest} from "../../../../src/models/ExtendedRequest";

@Controller('/app/api/v1')
export class ZoneController extends AbstractController {
    @Get('/public')
    public async publicRoute(request: Request, _response: Response): Promise<unknown> {
        return {userId: (request as ExtendedRequest).auth?.metadata?.userId ?? null};
    }

    @Get('/private')
    @RequiresAuth()
    public async privateRoute(request: Request, _response: Response): Promise<unknown> {
        return {userId: (request as ExtendedRequest).auth?.metadata?.userId ?? null};
    }

    @Post('/echo')
    public async echo(request: Request, _response: Response): Promise<unknown> {
        return {received: request.body};
    }

    @Get('/boom')
    public async boom(_request: Request, _response: Response): Promise<unknown> {
        throw new Error('boom');
    }
}

@Controller('/page')
export class PageController extends AbstractController {
    @Get('/private')
    @RequiresAuth()
    public async privatePage(_request: Request, _response: Response): Promise<unknown> {
        return {ok: true};
    }
}
