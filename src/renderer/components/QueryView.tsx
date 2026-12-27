import { useState } from 'react';
import type { DatabaseClient, ProviderInfo } from '../lib/db';
import { DynamicTable } from './DynamicTable';

export function QueryView({ client, info }: { client: DatabaseClient; info: ProviderInfo }) {
  const [language, setLanguage] = useState(info.queryLanguages[0]);
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<Record<string, unknown>[] | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    if (!query.trim() || running) return;
    setRunning(true);
    setError(null);
    setRows(null);
    try {
      setRows(await client.runQuery!(language.id, query));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Query failed');
    } finally {
      setRunning(false);
    }
  };

  const columns = [...new Set((rows ?? []).flatMap((row) => Object.keys(row)))].map((key) => ({ key, label: key }));

  return (
    <div className="space-y-6 text-gray-900">
      <div className="bg-white rounded-lg shadow p-6 space-y-4">
        <div className="flex justify-between items-center">
          <h2 className="text-2xl font-bold">Query</h2>
          <select
            aria-label="Query language"
            value={language.id}
            onChange={(e) => setLanguage(info.queryLanguages.find((l) => l.id === e.target.value)!)}
            className="px-3 py-2 border border-gray-300 rounded-md"
          >
            {info.queryLanguages.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </div>
        <textarea
          aria-label="Query"
          rows={6}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) run();
          }}
          placeholder={language.example}
          spellCheck={false}
          className="w-full px-3 py-2 border border-gray-300 rounded-md font-mono text-sm"
        />
        <div className="flex items-center gap-4">
          <button
            onClick={run}
            disabled={running || !query.trim()}
            className="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50"
          >
            {running ? 'Running...' : 'Run (⌘/Ctrl + Enter)'}
          </button>
          {language.id !== 'graphql' && (
            <p className="text-sm text-gray-600">Statements that change data run immediately, without confirmation.</p>
          )}
        </div>
      </div>

      {error && <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded">{error}</div>}
      {rows && (
        <div className="bg-white rounded-lg shadow p-6">
          <h3 className="text-xl font-bold mb-4">Results ({rows.length})</h3>
          {rows.length > 0 && <DynamicTable columns={columns} data={rows} />}
        </div>
      )}
    </div>
  );
}
