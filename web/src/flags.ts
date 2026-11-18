// Feature flags from the backend. No React, no browser code: this file also runs in Node.

/** api.getFlags(), or {} when the backend cannot be reached (never throws). */
export async function loadFlags(api: { getFlags(): Promise<Record<string, boolean>> }): Promise<Record<string, boolean>> {
  try {
    return await api.getFlags();
  } catch {
    return {};
  }
}

/** Unknown ids are off. */
export function isFlagOn(flags: Record<string, boolean>, id: string): boolean {
  return flags[id] === true;
}
