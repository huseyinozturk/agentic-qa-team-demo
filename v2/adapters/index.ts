import type { ProviderId, ResolvedProviderConfig } from '../roles.ts';
import type { ModelAdapter } from './types.ts';
import { FakeAdapter } from './fake.ts';
import { OpenCodeAdapter, type OpenCodeAdapterOptions } from './opencode.ts';
import { NativeAdapter } from './native/native-adapter.ts';

export * from './types.ts';
export * from './sandbox.ts';
export * from './sandbox-backend.ts';
export * from './jail-contract.ts';
export * from './opencode-home.ts';
export * from './fake.ts';
export * from './opencode.ts';
export * from './native/driver.ts';
export * from './native/http-proxy-client.ts';
export * from './native/anthropic.ts';
export * from './native/openai-compatible.ts';
export * from './native/openai.ts';
export * from './native/gemini.ts';
export * from './native/tool-relay.ts';
export * from './native/native-adapter.ts';
export * from '../broker/egress-proxy.ts';

export type AdapterRegistry = Record<string, ModelAdapter>;

const NATIVE_IDENTIFIERS = new Set<string>(['anthropic', 'openai', 'gemini', 'openai-compatible']);

function isNativeDriverName(value: unknown): boolean {
  return typeof value === 'string' && NATIVE_IDENTIFIERS.has(value);
}

/**
 * Resolve the adapter for one provider. Registry entries win; otherwise a
 * built-in native provider id or a profile-defined alias whose resolved
 * provider config uses a native driver gets a NativeAdapter. Built-in
 * `opencode` and `fake` entries come from the registry as before.
 */
export function resolveAdapter(
  registry: AdapterRegistry,
  provider: ProviderId,
  providerConfig?: ResolvedProviderConfig,
): ModelAdapter | undefined {
  const registered = registry[provider];
  if (registered) return registered;
  const driverName = providerConfig?.driver ?? provider;
  if (isNativeDriverName(driverName)) return new NativeAdapter(provider);
  if (providerConfig && (providerConfig.driver === 'opencode' || providerConfig.driver === 'fake')) {
    return registry[providerConfig.driver];
  }
  return undefined;
}

export function createDefaultAdapters(opts: OpenCodeAdapterOptions = {}): AdapterRegistry {
  return {
    opencode: new OpenCodeAdapter(opts),
    fake: new FakeAdapter(() => {
      throw new Error('fake adapter cannot execute live jobs');
    }),
    anthropic: new NativeAdapter('anthropic'),
    openai: new NativeAdapter('openai'),
    gemini: new NativeAdapter('gemini'),
    'openai-compatible': new NativeAdapter('openai-compatible'),
  };
}
