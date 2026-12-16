/** Compile-time flag from vite.config.ts `define`; `true` only in the connected e2e build. */
// eslint-disable-next-line no-underscore-dangle -- vite `define` globals are conventionally dunder
declare const __MQ_SYNTHETIC__: boolean;
/** Compile-time flag from vite.config.ts `define`; `true` only when built with VITE_MQ_CONNECTED=1. */
// eslint-disable-next-line no-underscore-dangle -- vite `define` globals are conventionally dunder
declare const __MQ_CONNECTED__: boolean;
// eslint-disable-next-line no-underscore-dangle -- vite compile-time switch
declare const __MQ_ARENA__: boolean;
