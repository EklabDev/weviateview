import { invoke, isTauri } from '@tauri-apps/api/core';
import type { Connection } from './db/types';

export interface Settings {
  connections: Connection[];
  activeId: string | null;
}

const STORAGE_KEY = 'weaviate-settings';

export function normalizeUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
}

/** Reads stored settings, upgrading the original single-Weaviate format if needed. */
export function parseSettings(raw: unknown): Settings {
  const stored = (raw ?? {}) as Partial<Settings> & { weaviateUrl?: string; apiKey?: string };
  if (Array.isArray(stored.connections)) {
    const connections = stored.connections;
    const active = connections.find((c) => c.id === stored.activeId) ?? connections[0];
    return { connections, activeId: active?.id ?? null };
  }
  if (stored.weaviateUrl) {
    const legacy: Connection = {
      id: 'legacy-weaviate',
      name: 'Weaviate',
      provider: 'weaviate',
      url: normalizeUrl(stored.weaviateUrl),
      apiKey: stored.apiKey || undefined,
    };
    return { connections: [legacy], activeId: legacy.id };
  }
  return { connections: [], activeId: null };
}

export async function getSettings(): Promise<Settings> {
  if (isTauri()) return parseSettings(await invoke('get_settings'));
  return parseSettings(JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null'));
}

export async function saveSettings(settings: Settings): Promise<void> {
  if (isTauri()) {
    await invoke('save_settings', { settings });
  } else {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  }
}
