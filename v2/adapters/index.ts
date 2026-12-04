import type { ProviderId } from '../roles.ts';
import type { ModelAdapter } from './types.ts';
import { ClaudeAdapter } from './claude.ts';
import { OpenCodeAdapter } from './opencode.ts';
import { T3BridgeAdapter } from './t3-bridge.ts';

export * from './types.ts';
export * from './sandbox.ts';
export * from './fake.ts';
export * from './claude.ts';
export * from './opencode.ts';
export * from './t3-bridge.ts';

export type AdapterRegistry = Record<ProviderId, ModelAdapter>;

export function createDefaultAdapters(opts: { bridgeAll?: boolean } = {}): AdapterRegistry {
  if (opts.bridgeAll) {
    return {
      claude: new T3BridgeAdapter('claude'),
      opencode: new T3BridgeAdapter('opencode'),
      antigravity: new T3BridgeAdapter('antigravity'),
      fake: new T3BridgeAdapter('fake'),
    };
  }
  return {
    claude: new ClaudeAdapter(),
    opencode: new OpenCodeAdapter(),
    antigravity: new T3BridgeAdapter('antigravity'),
    fake: new T3BridgeAdapter('fake'),
  };
}
