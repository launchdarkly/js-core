import once from '../../src/utils/once';

it('runs only the first call', () => {
  const fn = jest.fn();
  const wrapped = once(fn);

  wrapped(1, 2);
  wrapped(3, 4);

  expect(fn).toHaveBeenCalledTimes(1);
  expect(fn).toHaveBeenCalledWith(1, 2);
});

it('consumes the wrapper when the first call throws', () => {
  const fn = jest.fn(() => {
    throw new Error('first failed');
  });
  const wrapped = once(fn);

  expect(() => wrapped()).toThrow('first failed');
  expect(() => wrapped()).not.toThrow();
  expect(fn).toHaveBeenCalledTimes(1);
});
