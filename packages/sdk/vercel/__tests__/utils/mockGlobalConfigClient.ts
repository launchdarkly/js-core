import type { GlobalConfigClient } from '@vercel/global-config';

const mockGlobalConfigClient: GlobalConfigClient = {
  get: jest.fn(),
  getAll: jest.fn(),
  digest: jest.fn(),
  has: jest.fn(),
  connection: {
    baseUrl: '',
    id: '',
    token: '',
    version: '',
    type: 'vercel',
  },
};

export default mockGlobalConfigClient;
