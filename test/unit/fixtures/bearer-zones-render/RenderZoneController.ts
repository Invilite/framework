import {Request, Response} from "express";
import {Controller, Get, Render} from "../../../../src/decorators/WebServer";
import {AbstractController} from "../../../../src/controllers/AbstractController";

@Controller('/app/api')
export class RenderZoneController extends AbstractController {
    @Get('/page')
    @Render('page')
    public async page(_request: Request, _response: Response): Promise<Record<string, unknown>> {
        return {};
    }
}
