import { PayloadProcessor } from '../../../src/internal/fdv2/payloadProcessor';

describe('given a payload processor with terminal-action listeners', () => {
  it('surfaces a goodbye action to the goodbye listener', () => {
    const errorHandler = jest.fn();
    const goodbyeListener = jest.fn();
    const processor = new PayloadProcessor({}, errorHandler);
    processor.addGoodbyeListener(goodbyeListener);

    processor.processEvents([{ event: 'goodbye', data: { reason: 'server shutdown' } }]);

    expect(goodbyeListener).toHaveBeenCalledWith('server shutdown');
    expect(errorHandler).not.toHaveBeenCalled();
  });

  it('surfaces a server error action to the server error listener', () => {
    const errorHandler = jest.fn();
    const serverErrorListener = jest.fn();
    const processor = new PayloadProcessor({}, errorHandler);
    processor.addServerErrorListener(serverErrorListener);

    processor.processEvents([
      { event: 'error', data: { reason: 'over rate limit', payload_id: 'p1' } },
    ]);

    expect(serverErrorListener).toHaveBeenCalledWith('p1', 'over rate limit');
    expect(errorHandler).not.toHaveBeenCalled();
  });

  it('silently ignores the terminal actions when no listeners are registered', () => {
    const errorHandler = jest.fn();
    const processor = new PayloadProcessor({}, errorHandler);

    processor.processEvents([
      { event: 'goodbye', data: { reason: 'server shutdown' } },
      { event: 'error', data: { reason: 'over rate limit' } },
    ]);

    expect(errorHandler).not.toHaveBeenCalled();
  });
});
