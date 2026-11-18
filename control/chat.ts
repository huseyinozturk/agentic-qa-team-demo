// Chat channels (Slack-like, one YAML file per channel): loading, scenario overlays,
// and flattening (a thread reply is a message too).
import fs from 'node:fs';
import path from 'node:path';
import { loadYaml, toolsDir } from './lib.ts';

export type ChatMessage = { at: string; author: string; text: string; thread?: ChatMessage[] };
export type ChatChannel = { channel: string; messages?: ChatMessage[] };

export const chatDir = () => path.join(toolsDir(), 'chat');

export function loadChatChannels(dir = chatDir()): ChatChannel[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.yaml'))
    .sort()
    .map((f) => loadYaml<ChatChannel>(path.join(dir, f)))
    .filter((c) => c && c.channel);
}

// Append the overlay's messages to the channel with that name (create it if missing).
export function mergeChatOverlay(channels: ChatChannel[], overlay: ChatChannel | null | undefined): ChatChannel[] {
  if (!overlay?.channel) return channels;
  const out = channels.map((c) => ({ ...c, messages: [...(c.messages ?? [])] }));
  const hit = out.find((c) => c.channel === overlay.channel);
  if (hit) hit.messages = [...hit.messages, ...(overlay.messages ?? [])];
  else out.push({ channel: overlay.channel, messages: [...(overlay.messages ?? [])] });
  return out;
}

// Flatten: thread replies become plain messages in the channel's list.
export function flattenChannel(c: ChatChannel): { channel: string; messages: ChatMessage[] } {
  const messages: ChatMessage[] = [];
  for (const m of c.messages ?? []) {
    messages.push({ at: m.at, author: m.author, text: m.text });
    for (const r of m.thread ?? []) messages.push({ at: r.at, author: r.author, text: r.text });
  }
  return { channel: c.channel, messages };
}
