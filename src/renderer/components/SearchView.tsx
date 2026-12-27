import { useState } from 'react';
import type { CollectionInfo, DatabaseClient, ProviderInfo, Row } from '../lib/db';
import { DynamicTable, ColumnDef, propertyColumns } from './DynamicTable';

interface SearchViewProps {
  client: DatabaseClient;
  info: ProviderInfo;
  collections: CollectionInfo[];
}

const inputClass =
  'w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500';

export function SearchView({ client, info, collections }: SearchViewProps) {
  const [collectionKey, setCollectionKey] = useState('');
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState(info.searchModes[0]);
  const [limit, setLimit] = useState(10);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<Row[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const collection = collections.find((c) => c.key === collectionKey);
  const searchable = collection?.properties.filter((p) => !p.readOnly) ?? [];

  const handleSearch = async () => {
    if (!collection || !query.trim() || loading) return;
    setLoading(true);
    setError(null);
    setResults(null);
    try {
      const properties =
        mode.usesProperties && excluded.size
          ? searchable.map((p) => p.name).filter((name) => !excluded.has(name))
          : undefined;
      if (properties && !properties.length) throw new Error('Select at least one property to search');
      setResults(await client.search(collection, { mode: mode.id, query, limit, properties }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Search failed');
    } finally {
      setLoading(false);
    }
  };

  const toggleProperty = (name: string) => {
    setExcluded((prev) => {
      const next = new Set(prev);
      if (!next.delete(name)) next.add(name);
      return next;
    });
  };

  const columns: ColumnDef[] = collection ? propertyColumns(collection) : [];
  for (const metric of ['distance', 'score'] as const) {
    if (results?.some((row) => row._additional[metric] !== undefined)) {
      columns.unshift({
        key: `_${metric}`,
        label: metric,
        render: (_value, row) => row?._additional?.[metric]?.toFixed(4) ?? '',
      });
    }
  }

  return (
    <div className="space-y-6 text-gray-900">
      <div className="bg-white rounded-lg shadow p-6">
        <h2 className="text-2xl font-bold mb-4">Search</h2>

        <div className="space-y-4">
          <label className="block text-sm font-medium text-gray-700">
            Collection *
            <select
              value={collectionKey}
              onChange={(e) => {
                setCollectionKey(e.target.value);
                setExcluded(new Set());
                setResults(null);
              }}
              className={inputClass}
            >
              <option value="">Select a collection...</option>
              {collections.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.name}
                  {c.kind === 'edge' ? ' (relationship)' : ''}
                  {c.count === null ? '' : ` (${c.count} objects)`}
                </option>
              ))}
            </select>
          </label>

          <label className="block text-sm font-medium text-gray-700">
            Search Query *
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSearch();
              }}
              placeholder={mode.placeholder}
              className={inputClass}
            />
          </label>

          <div className="grid grid-cols-2 gap-4">
            <label className="block text-sm font-medium text-gray-700">
              Search Type
              <select
                value={mode.id}
                onChange={(e) => {
                  setMode(info.searchModes.find((m) => m.id === e.target.value)!);
                  setResults(null);
                }}
                className={inputClass}
              >
                {info.searchModes.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="block text-sm font-medium text-gray-700">
              Results Limit
              <input
                type="number"
                value={limit}
                onChange={(e) => setLimit(Math.min(100, Math.max(1, parseInt(e.target.value) || 10)))}
                min="1"
                max="100"
                className={inputClass}
              />
            </label>
          </div>

          {mode.usesProperties && searchable.length > 0 && (
            <div>
              <span className="block text-sm font-medium text-gray-700 mb-2">Search Properties</span>
              <div className="flex flex-wrap gap-2 p-3 border border-gray-300 rounded-md bg-gray-50 max-h-40 overflow-y-auto">
                {searchable.map((prop) => (
                  <label key={prop.name} className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={!excluded.has(prop.name)}
                      onChange={() => toggleProperty(prop.name)}
                    />
                    <span className="text-sm text-gray-900">
                      {prop.name} <span className="text-gray-600">[{prop.dataType[0]}]</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}

          <button
            onClick={handleSearch}
            disabled={loading || !query.trim() || !collection}
            className="w-full px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {loading ? 'Searching...' : 'Search'}
          </button>
        </div>
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded">{error}</div>}

      {results && results.length > 0 && (
        <div className="bg-white rounded-lg shadow p-6">
          <h3 className="text-xl font-bold mb-4">Search Results ({results.length})</h3>
          <DynamicTable columns={columns} data={results} />
        </div>
      )}

      {results?.length === 0 && (
        <div className="bg-yellow-50 border border-yellow-200 text-yellow-700 px-4 py-3 rounded">
          No results found. Try adjusting your search query or search type.
        </div>
      )}
    </div>
  );
}
