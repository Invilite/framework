import 'reflect-metadata';

const SOCKET_ENDPOINT_METADATA: string = 'SocketEndpoint';

export interface SocketEndpointOptions {
    browserClient?: boolean;
}

export interface SocketEndpointDefinition {
    /** Full path of the socket, like in @WebSocketListener. */
    path: string;
    browserClient: boolean;
}

/**
 * Accepts sockets under `path` and speaks the channel protocol on them. Goes on a class extending
 * AbstractSocketEndpoint in a `controllers/` directory; WebServer finds it there and checks it after the scan.
 */
export const SocketEndpoint: (path: string, options?: SocketEndpointOptions) => ClassDecorator = (path: string, options: SocketEndpointOptions = {}): ClassDecorator => {
    return (target: object): void => {
        Reflect.defineMetadata(SOCKET_ENDPOINT_METADATA, {path, browserClient: options.browserClient !== false}, target);
    };
};

export function readSocketEndpoint(target: object): SocketEndpointDefinition | null {
    return Reflect.getOwnMetadata(SOCKET_ENDPOINT_METADATA, target) ?? null;
}
