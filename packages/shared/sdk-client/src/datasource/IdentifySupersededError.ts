/** Signals that a newer identify superseded an older identify. */
export class IdentifySupersededError extends Error {
  constructor() {
    super('Identification superseded by a new identify call.');
    this.name = 'IdentifySupersededError';
  }
}
