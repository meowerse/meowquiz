/** Compile-time flag from vite.config.ts `define`; `true` only when built with VITE_MQ_LIBRARY=1 (default OFF). */
// eslint-disable-next-line no-underscore-dangle -- vite `define` globals are conventionally dunder
declare const __MQ_LIBRARY__: boolean;
// eslint-disable-next-line no-underscore-dangle -- vite define
declare const __MQ_PUBLIC__: boolean;
