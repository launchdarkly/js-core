import { createSynchronizerSlot } from '../../../src/internal/fdv2/SynchronizerSlot';

function factory() {
  return { create: jest.fn() };
}

it('creates an available synchronizer slot by default', () => {
  const slot = createSynchronizerSlot(factory());

  expect(slot.state).toBe('available');
  expect(slot.isFDv1Fallback).toBe(false);
});

it('creates a blocked synchronizer slot for FDv1 fallback', () => {
  const slot = createSynchronizerSlot(factory(), { isFDv1Fallback: true });

  expect(slot.state).toBe('blocked');
  expect(slot.isFDv1Fallback).toBe(true);
});

it('allows an explicit initial slot state', () => {
  const slot = createSynchronizerSlot(factory(), {
    isFDv1Fallback: true,
    initialState: 'available',
  });

  expect(slot.state).toBe('available');
  expect(slot.isFDv1Fallback).toBe(true);
});
