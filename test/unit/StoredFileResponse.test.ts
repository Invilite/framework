import express from 'express';
import http from 'http';
import {AddressInfo} from 'net';
import {once} from 'events';
import {Readable} from 'stream';
import {ExtendedRequest} from '../../src/models/ExtendedRequest';
import StoredFileResponse from '../../src/utils/StoredFileResponse';

interface OpenRequest {
    request: ExtendedRequest;
    response: express.Response;
    client: http.ClientRequest;
    loggedErrors: unknown[][];
}

describe('StoredFileResponse', () => {
    let server: http.Server;
    let open: Promise<OpenRequest>;

    beforeEach(async (): Promise<void> => {
        const application: express.Express = express();
        server = application.listen(0, '127.0.0.1');
        await once(server, 'listening');
        open = new Promise<OpenRequest>((resolve): void => {
            application.get('/file', (request: express.Request, response: express.Response): void => {
                const loggedErrors: unknown[][] = [];
                const extended: ExtendedRequest = Object.assign(request, {
                    logger: {error: (...details: unknown[]): void => { loggedErrors.push(details); }},
                }) as unknown as ExtendedRequest;
                resolve({request: extended, response, client, loggedErrors});
            });
        });
        const client: http.ClientRequest = http.get({
            host: '127.0.0.1',
            port: (server.address() as AddressInfo).port,
            path: '/file',
            agent: false,
        });
        client.on('error', (): void => undefined);
    });

    afterEach(async (): Promise<void> => {
        server.closeAllConnections();
        server.close();
        await once(server, 'close');
    });

    function send(opened: OpenRequest, stream: Readable, contentDisposition: string = 'inline'): Promise<void> {
        return StoredFileResponse.send(opened.request, opened.response, {
            stream,
            size: 5,
            contentType: 'image/jpeg',
            cacheControl: 'private, no-store',
            contentDisposition,
        });
    }

    it('releases the storage stream when the client left before the file was opened, so a later connection error cannot end the process', async () => {
        const opened: OpenRequest = await open;
        const stream: Readable = new Readable({read: (): void => undefined});
        opened.client.destroy();
        await once(opened.response, 'close');

        await send(opened, stream);

        expect(stream.destroyed).toBe(true);
        expect(opened.request.selfResponding).toBe(true);
        expect(opened.loggedErrors).toEqual([]);
    });

    it('releases the storage stream when a header is rejected, and passes the error to the caller', async () => {
        const opened: OpenRequest = await open;
        const stream: Readable = new Readable({read: (): void => undefined});

        await expect(send(opened, stream, 'attachment; filename=\u0142')).rejects.toThrow('Invalid character');

        expect(stream.destroyed).toBe(true);
    });

    it('does not cut off a client that is still waiting: only an abandoned response releases the stream early', async () => {
        const opened: OpenRequest = await open;
        const received: Promise<Buffer> = (async (): Promise<Buffer> => {
            const [message]: http.IncomingMessage[] = await once(opened.client, 'response') as http.IncomingMessage[];
            const chunks: Buffer[] = [];
            for await (const chunk of message) {
                chunks.push(chunk as Buffer);
            }
            return Buffer.concat(chunks);
        })();

        await send(opened, Readable.from([Buffer.from('photo')]));

        expect((await received).toString()).toBe('photo');
    });
});
