import {Request, Response} from "express";
import {Controller, Get} from "../../../../src/decorators/WebServer";
import {AbstractController} from "../../../../src/controllers/AbstractController";

@Controller('/authenticated-middlewares')
export class AuthenticatedMiddlewaresController extends AbstractController {
    @Get('/')
    public async read(_request: Request, response: Response): Promise<unknown> {
        return {
            authenticatedValue: response.locals.authenticatedValue ?? null,
            plainMiddlewareSawAuth: response.locals.plainMiddlewareSawAuth ?? null,
            authenticatedMiddlewareSawAuth: response.locals.authenticatedMiddlewareSawAuth ?? null,
        };
    }

    @Get('/order')
    public async readOrder(_request: Request, response: Response): Promise<unknown> {
        return {
            authenticatedOrder: response.locals.authenticatedOrder ?? null,
        };
    }
}
