import { useEffect, useState } from 'react';
import { connect, providers } from '../lib/db';
import type { Connection, ConnectionField, ProviderId } from '../lib/db';
import { getSettings, normalizeUrl, saveSettings, Settings } from '../lib/settings';

interface SettingsModalProps {
  onClose: () => void;
  onSave: () => void;
}

const FIELDS: Record<ConnectionField, { label: string; secret?: boolean }> = {
  apiKey: { label: 'API Key', secret: true },
  username: { label: 'Username' },
  password: { label: 'Password', secret: true },
  tenant: { label: 'Tenant' },
  database: { label: 'Database' },
};

const PLACEHOLDERS: Partial<Record<ProviderId, Partial<Record<ConnectionField, string>>>> = {
  neo4j: { username: 'neo4j', database: 'neo4j' },
  arcadedb: { username: 'root' },
  arangodb: { username: 'root', database: '_system' },
  chroma: { tenant: 'default_tenant', database: 'default_database' },
};

const newConnection = (): Connection => ({
  id: crypto.randomUUID(),
  name: '',
  provider: 'weaviate',
  url: '',
});

/** Drops fields left over from another provider and fills in the defaults. */
function clean(connection: Connection): Connection {
  const { info } = providers[connection.provider];
  const result: Connection = {
    id: connection.id,
    provider: connection.provider,
    name: connection.name.trim() || info.label.replace(/ \(.*\)/, ''),
    url: info.isFolder ? connection.url.trim() : normalizeUrl(connection.url || info.defaultUrl),
  };
  for (const field of info.fields) {
    if (connection[field]) result[field] = connection[field];
  }
  return result;
}

export function SettingsModal({ onClose, onSave }: SettingsModalProps) {
  const [settings, setSettings] = useState<Settings>({ connections: [], activeId: null });
  const [draft, setDraft] = useState<Connection>(newConnection);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    getSettings().then(
      (stored) => {
        setSettings(stored);
        const active = stored.connections.find((c) => c.id === stored.activeId);
        if (active) setDraft(active);
      },
      (err) => setMessage({ ok: false, text: String(err) }),
    );
  }, []);

  const { info } = providers[draft.provider];
  const isSaved = settings.connections.some((c) => c.id === draft.id);
  const missing =
    (info.required ?? []).some((field) => !draft[field]?.trim()) || (info.isFolder && !draft.url.trim());

  const select = (connection: Connection) => {
    setDraft(connection);
    setMessage(null);
    setConfirmRemove(false);
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (err) {
      // Tauri rejects with a plain string.
      setMessage({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const test = () =>
    run(async () => {
      const found = await connect(clean(draft)).listCollections();
      setMessage({ ok: true, text: `Connected to ${info.label}. Found ${found.length} collections.` });
    });

  const save = () =>
    run(async () => {
      const connection = clean(draft);
      const connections = isSaved
        ? settings.connections.map((c) => (c.id === connection.id ? connection : c))
        : [...settings.connections, connection];
      await saveSettings({ connections, activeId: connection.id });
      onSave();
    });

  const remove = () =>
    run(async () => {
      const connections = settings.connections.filter((c) => c.id !== draft.id);
      const activeId = settings.activeId === draft.id ? (connections[0]?.id ?? null) : settings.activeId;
      await saveSettings({ connections, activeId });
      onSave();
    });

  const inputClass =
    'w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500';

  const input = (id: 'name' | 'url' | ConnectionField, label: string, placeholder = '', secret = false) => (
    <div key={id}>
      <label htmlFor={id} className="block text-sm font-medium text-gray-700 mb-1">
        {label}
      </label>
      <input
        id={id}
        type={secret ? 'password' : 'text'}
        autoComplete="off"
        value={draft[id] ?? ''}
        onChange={(e) => {
          setDraft({ ...draft, [id]: e.target.value });
          setMessage(null);
        }}
        placeholder={placeholder}
        className={inputClass}
      />
    </div>
  );

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 text-gray-900">
      <div className="bg-white rounded-lg p-6 w-full max-w-3xl max-h-[90vh] overflow-y-auto">
        <h2 className="text-2xl font-bold mb-4">Connections</h2>

        <div className="flex gap-6">
          <div className="w-48 shrink-0 space-y-1 border-r border-gray-200 pr-4">
            {settings.connections.map((c) => (
              <button
                key={c.id}
                onClick={() => select(c)}
                className={`block w-full text-left px-3 py-2 rounded-md ${
                  c.id === draft.id ? 'bg-blue-50 text-blue-700' : 'hover:bg-gray-100'
                }`}
              >
                <span className="block text-sm font-medium truncate">{c.name}</span>
                <span className="block text-xs text-gray-600">{providers[c.provider]?.info.label}</span>
              </button>
            ))}
            <button
              onClick={() => select(newConnection())}
              className="block w-full text-left px-3 py-2 text-sm text-blue-600 hover:text-blue-800"
            >
              + New connection
            </button>
          </div>

          <div className="flex-1 space-y-4">
            <div>
              <label htmlFor="provider" className="block text-sm font-medium text-gray-700 mb-1">
                Database
              </label>
              <select
                id="provider"
                value={draft.provider}
                onChange={(e) => {
                  const provider = e.target.value as ProviderId;
                  // An address does not carry over between a server and a folder.
                  const keepUrl = Boolean(info.isFolder) === Boolean(providers[provider].info.isFolder);
                  select({ ...draft, provider, url: keepUrl ? draft.url : '' });
                }}
                className={inputClass}
              >
                {(['Vector', 'Search', 'Multimodal', 'Graph', 'Multi-model'] as const).map((category) => (
                  <optgroup key={category} label={category}>
                    {Object.values(providers)
                      .filter((p) => p.info.category === category)
                      .map((p) => (
                        <option key={p.info.id} value={p.info.id}>
                          {p.info.label}
                        </option>
                      ))}
                  </optgroup>
                ))}
              </select>
            </div>

            {input('name', 'Name', info.label)}
            {info.isFolder
              ? input('url', 'Folder that holds the tables *', '/Users/you/data/my-lancedb')
              : input('url', 'URL', info.defaultUrl)}
            {info.fields.map((field) =>
              input(
                field,
                `${FIELDS[field].label}${info.required?.includes(field) ? ' *' : ''}`,
                PLACEHOLDERS[draft.provider]?.[field] ?? (info.required?.includes(field) ? '' : 'Optional'),
                FIELDS[field].secret,
              ),
            )}

            {message && (
              <div
                className={`px-4 py-3 rounded border break-words ${
                  message.ok ? 'bg-green-50 border-green-200 text-green-700' : 'bg-red-50 border-red-200 text-red-700'
                }`}
              >
                {message.text}
              </div>
            )}

            <div className="flex gap-2">
              <button
                onClick={test}
                disabled={busy || missing}
                className="flex-1 px-4 py-2 bg-gray-100 text-gray-700 rounded-md hover:bg-gray-200 disabled:opacity-50"
              >
                Test Connection
              </button>
              <button
                onClick={save}
                disabled={busy || missing}
                className="flex-1 px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50"
              >
                Save & Connect
              </button>
              {isSaved && (
                <button
                  onClick={() => (confirmRemove ? remove() : setConfirmRemove(true))}
                  disabled={busy}
                  className="px-4 py-2 bg-red-100 text-red-700 rounded-md hover:bg-red-200"
                >
                  {confirmRemove ? 'Really remove?' : 'Remove'}
                </button>
              )}
              <button onClick={onClose} className="px-4 py-2 bg-gray-200 text-gray-700 rounded-md hover:bg-gray-300">
                Cancel
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
