import 'reflect-metadata';

export interface WebSocketListenerOptions {
    maxPayload?: number;
}

export const WebSocketListener: (path: string, options?: WebSocketListenerOptions) => MethodDecorator = (
    path: string,
    options: WebSocketListenerOptions = {},
): MethodDecorator => {
    const metadataKey: string = 'WebSocketHandlers';
    return (target: object, propertyKey: string | symbol): void => {
        const routes: any[] = Reflect.getOwnMetadata(metadataKey, target.constructor) || [];
        routes.push({ path, function: propertyKey.toString(), maxPayload: options.maxPayload });
        Reflect.defineMetadata(metadataKey, routes, target.constructor);
    };
};