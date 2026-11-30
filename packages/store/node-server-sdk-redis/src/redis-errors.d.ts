/**
 * The redis-errors package ships JavaScript only. It has no declaration
 * files. ioredis 6.1.0 exports its error classes from the package entry
 * point, so the ioredis declaration files import types from redis-errors.
 * Declare those types here so this package keeps full library checking.
 *
 * The declarations describe redis-errors 1.2.0. That is the only version
 * ever published, and ioredis pins it exactly.
 */
declare module 'redis-errors' {
  /** Base class for every error that redis-errors defines. */
  export class RedisError extends Error {
    get name(): string;
  }

  /** The protocol parser rejected a reply from the server. */
  export class ParserError extends RedisError {
    constructor(message: string, buffer: Buffer, offset: number);

    get name(): string;

    /** The part of the input that the parser rejected. */
    buffer: Buffer;

    /** The position in the input where the parser stopped. */
    offset: number;
  }

  /** The server returned an error reply. */
  export class ReplyError extends RedisError {
    constructor(message: string);

    get name(): string;
  }

  /** An operation stopped before it completed. */
  export class AbortError extends RedisError {
    get name(): string;
  }

  /** The caller stopped an operation before it completed. */
  export class InterruptError extends AbortError {
    get name(): string;
  }
}
