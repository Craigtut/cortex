/**
 * Inspector protocol version. Sent in the auth challenge; the hub supports
 * this version and the one before it. Additive changes (a new record kind, a
 * new optional field) do not bump it: readers ignore unknown kinds and fields.
 */
export const INSPECTOR_PROTOCOL_VERSION = 1;

/** Default hub port on 127.0.0.1. Overridden by the inspector config file. */
export const INSPECTOR_DEFAULT_PORT = 9737;

/** WebSocket path apps dial on the hub. */
export const INSPECTOR_APP_PATH = '/app';
