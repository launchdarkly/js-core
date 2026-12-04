import { createClient } from '@vercel/global-config';

import { init } from '@launchdarkly/vercel-server-sdk';

const globalConfigClient = createClient(process.env.GLOBAL_CONFIG ?? process.env.EDGE_CONFIG);
if (!globalConfigClient) {
  throw new Error('Global Config client could not be initialized');
}
export const ldEdgeClient = init(process.env.LD_CLIENT_SIDE_ID || '', globalConfigClient);
