import { runInNewContext } from 'node:vm';

import { errorMessage, safeString } from '../../src';

function revokedProxy(): object {
  const { proxy, revoke } = Proxy.revocable({}, {});
  revoke();
  return proxy;
}

function errorWithMessage(get: () => unknown): Error {
  const err = new Error('unused');
  Object.defineProperty(err, 'message', { get });
  return err;
}

it.each([
  { name: 'a string', value: 'text', expected: 'text' },
  { name: 'a number', value: 42, expected: '42' },
  { name: 'undefined', value: undefined, expected: 'undefined' },
  { name: 'null', value: null, expected: 'null' },
  { name: 'a symbol', value: Symbol('thrown'), expected: 'Symbol(thrown)' },
  { name: 'an error', value: new Error('failed'), expected: 'Error: failed' },
  {
    name: 'an object without a prototype',
    value: Object.create(null),
    expected: '[object Object]',
  },
  {
    name: 'an object whose toString throws',
    value: {
      toString() {
        throw new Error('no string form');
      },
    },
    expected: '[object Object]',
  },
  { name: 'a revoked proxy', value: revokedProxy(), expected: '[unprintable value]' },
])('converts $name to a string', ({ value, expected }) => {
  expect(safeString(value)).toBe(expected);
});

it.each([
  { name: 'an error', value: new Error('failed'), expected: 'failed' },
  { name: 'an error subclass', value: new TypeError('bad type'), expected: 'bad type' },
  { name: 'a string', value: 'text', expected: 'text' },
  { name: 'a symbol', value: Symbol('thrown'), expected: 'Symbol(thrown)' },
  {
    name: 'an object without a prototype',
    value: Object.create(null),
    expected: '[object Object]',
  },
  { name: 'a revoked proxy', value: revokedProxy(), expected: '[unprintable value]' },
  {
    name: 'a proxy whose getPrototypeOf trap throws',
    value: new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error('no prototype');
        },
      },
    ),
    expected: '[object Object]',
  },
  {
    name: 'an error whose message getter throws',
    value: errorWithMessage(() => {
      throw new Error('no message');
    }),
    expected: '[object Error]',
  },
  {
    name: 'an error whose message is a symbol',
    value: errorWithMessage(() => Symbol('message')),
    expected: '[object Error]',
  },
  {
    name: 'an error whose message is an object without a prototype',
    value: errorWithMessage(() => Object.create(null)),
    expected: '[object Error]',
  },
])('gets a message from $name', ({ value, expected }) => {
  expect(errorMessage(value)).toBe(expected);
});

it('gets a message from an error that another realm creates', () => {
  const err: unknown = runInNewContext('new Error("failed")');
  // The Error type of this realm does not recognize the error.
  expect(err).not.toBeInstanceOf(Error);
  expect(errorMessage(err)).toBe('failed');
});
