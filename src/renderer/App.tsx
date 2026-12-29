import { ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { CollectionsList } from './components/CollectionsList';
import { CollectionView } from './components/CollectionView';
import { QueryView } from './components/QueryView';
import { SearchView } from './components/SearchView';
import { SettingsModal } from './components/SettingsModal';
import { connect, providers } from './lib/db';
import type { CollectionInfo, Connection } from './lib/db';
import { getSettings, saveSettings, Settings } from './lib/settings';

type Tab = 'collections' | 'search' | 'query';

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Everything tied to one connection. Remounted when it changes, so no state carries over. */
function Workspace({ connection, controls }: { connection: Connection; controls: ReactNode }) {
  const { info } = providers[connection.provider];
  const client = useMemo(() => connect(connection), [connection]);
  const [activeTab, setActiveTab] = useState<Tab>('collections');
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [collections, setCollections] = useState<CollectionInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadCollections = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setCollections(await client.listCollections());
    } catch (err) {
      setError(errorText(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    loadCollections();
  }, [loadCollections]);

  const handleTabChange = (tab: Tab) => {
    setActiveTab(tab);
    setSelectedKey(null);
    // Refetch so the lists are up to date.
    if (tab !== 'query') loadCollections();
  };

  const selectedCollection = collections.find((c) => c.key === selectedKey);
  const tabs: Tab[] = info.queryLanguages.length ? ['collections', 'search', 'query'] : ['collections', 'search'];

  return (
    <div className="min-h-screen bg-gray-50">
      <div className="bg-white shadow">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-4 text-gray-900">
          <div className="flex justify-between items-center mb-4">
            <h1 className="text-2xl font-bold">WeviateView</h1>
            {controls}
          </div>

          <div className="flex gap-2 border-b border-gray-200">
            {tabs.map((tab) => (
              <button
                key={tab}
                onClick={() => handleTabChange(tab)}
                className={`px-4 py-2 font-medium text-sm border-b-2 transition-colors capitalize ${
                  activeTab === tab
                    ? 'border-blue-600 text-blue-600'
                    : 'border-transparent text-gray-700 hover:text-gray-900'
                }`}
              >
                {tab}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        {error && (
          <div className="mb-4 p-4 bg-red-50 border border-red-200 rounded">
            <p className="text-red-700">{error}</p>
            <button onClick={loadCollections} className="mt-2 text-blue-600 hover:text-blue-800">
              Retry
            </button>
          </div>
        )}

        {activeTab === 'search' && <SearchView client={client} info={info} collections={collections} />}
        {activeTab === 'query' && <QueryView client={client} info={info} />}

        {activeTab === 'collections' && !selectedCollection &&
          (loading ? (
            <div className="flex items-center justify-center h-64 text-gray-900">
              <div className="text-lg">Loading collections...</div>
            </div>
          ) : (
            <CollectionsList
              client={client}
              info={info}
              collections={collections}
              onDeleteSuccess={loadCollections}
              onCollectionClick={(c) => setSelectedKey(c.key)}
            />
          ))}

        {activeTab === 'collections' && selectedCollection && (
          <CollectionView
            key={selectedCollection.key}
            client={client}
            collection={selectedCollection}
            info={info}
            onBack={() => setSelectedKey(null)}
            onChanged={loadCollections}
          />
        )}
      </div>
    </div>
  );
}

export function App() {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  const loadSettings = useCallback(async () => {
    try {
      setSettings(await getSettings());
    } catch (err) {
      setSettings({ connections: [], activeId: null });
      setError(errorText(err));
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  if (!settings) return null;

  const connection = settings.connections.find((c) => c.id === settings.activeId);

  const switchConnection = (activeId: string) => {
    const next = { ...settings, activeId };
    setSettings(next);
    saveSettings(next).catch((err) => console.error('Could not remember the active connection:', err));
  };

  const settingsModal = settingsOpen && (
    <SettingsModal
      onClose={() => setSettingsOpen(false)}
      onSave={() => {
        setSettingsOpen(false);
        loadSettings();
      }}
    />
  );

  if (!connection || !providers[connection.provider]) {
    return (
      <div className="min-h-screen bg-gray-50 p-8 text-gray-900">
        <div className="max-w-4xl mx-auto bg-white rounded-lg shadow p-8 text-center">
          <h1 className="text-3xl font-bold mb-4">WeviateView</h1>
          <p className="text-gray-600 mb-6">
            Connect to a vector, graph or multi-model database to get started.
          </p>
          {error && <p className="text-red-700 mb-6">{error}</p>}
          <button
            onClick={() => setSettingsOpen(true)}
            className="px-6 py-3 bg-blue-600 text-white rounded-md hover:bg-blue-700"
          >
            Configure Connection
          </button>
        </div>
        {settingsModal}
      </div>
    );
  }

  return (
    <>
      <Workspace
        key={JSON.stringify(connection)}
        connection={connection}
        controls={
          <div className="flex gap-2">
            <select
              aria-label="Connection"
              value={connection.id}
              onChange={(e) => switchConnection(e.target.value)}
              className="px-3 py-2 border border-gray-300 rounded-md"
            >
              {settings.connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.provider})
                </option>
              ))}
            </select>
            <button
              onClick={() => setSettingsOpen(true)}
              className="px-4 py-2 bg-gray-200 text-gray-700 rounded-md hover:bg-gray-300"
            >
              Connections
            </button>
          </div>
        }
      />
      {settingsModal}
    </>
  );
}
