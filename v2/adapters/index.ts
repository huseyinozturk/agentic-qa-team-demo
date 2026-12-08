import type { ProviderId } from '../roles.ts';
import type { ModelAdapter } from './types.ts';
import { FakeAdapter } from './fake.ts';
import { OpenCodeAdapter, type OpenCodeAdapterOptions } from './opencode.ts';

export * from './types.ts';
export * from './sandbox.ts';
export * from './sandbox-backend.ts';
export * from './jail-contract.ts';
export * from './opencode-home.ts';
export * from './fake.ts';
export * from './opencode.ts';
export * from '../broker/egress-proxy.ts';

export type AdapterRegistry = Record<ProviderId, ModelAdapter>;

export function createDefaultAdapters(opts: OpenCodeAdapterOptions = {}): AdapterRegistry {
  return {
    opencode: new OpenCodeAdapter(opts),
    fake: new FakeAdapter(() => {
      throw new Error('fake adapter cannot execute live jobs');
    }),
  };
}
