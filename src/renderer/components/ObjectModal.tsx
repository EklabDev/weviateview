import { useEffect, useMemo, useState } from 'react';
import type { CollectionInfo, DatabaseClient, Neighbor, PropertyInfo } from '../lib/db';
import { matchesType } from '../lib/db/util';

interface ObjectModalProps {
  client: DatabaseClient;
  collection: CollectionInfo;
  /** The object to edit; omit to create a new one. */
  objectId?: string;
  onClose: () => void;
  onSuccess: () => void;
}

const inputClass = 'w-full px-3 py-2 border border-gray-300 rounded-md';

const isNumeric = (type: string) => type === 'int' || type === 'number';

function parseNumber(name: string, type: string, value: unknown): number {
  const number = value === '' ? NaN : Number(value);
  if (!Number.isFinite(number) || (type === 'int' && !Number.isSafeInteger(number))) {
    throw new Error(`${name} must be ${type === 'int' ? 'a whole number' : 'a number'}`);
  }
  return number;
}

function parseJson(name: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${name} is not valid JSON`);
  }
}

/** Turns what was typed into the value to store. null clears the field. */
function toValue({ name, dataType }: PropertyInfo, input: unknown): unknown {
  const type = dataType[0] ?? 'text';
  const base = type.replace('[]', '');
  if (type === 'json') return String(input).trim() ? parseJson(name, String(input)) : null;
  if (type.endsWith('[]')) {
    return isNumeric(base) ? (input as unknown[]).map((item) => parseNumber(name, base, item)) : input;
  }
  if (isNumeric(type)) return input === '' ? null : parseNumber(name, type, input);
  return input;
}

function readBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function toDateInput(value: unknown): string {
  const date = new Date(String(value ?? ''));
  return isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 16);
}

function Field({
  prop,
  value,
  isEdited,
  onChange,
}: {
  prop: PropertyInfo;
  value: unknown;
  isEdited: boolean;
  onChange: (value: unknown) => void;
}) {
  const type = prop.dataType[0] ?? 'text';
  const base = type.replace('[]', '');
  const label = (
    <span className="block text-sm font-medium text-gray-700">
      {prop.name} {prop.description && <span className="text-gray-600">({prop.description})</span>}
      <span className="text-gray-600 ml-2">[{type === 'date' ? 'date, UTC' : type}]</span>
    </span>
  );

  if (type === 'boolean') {
    return (
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange(e.target.checked)} />
        {label}
      </label>
    );
  }

  if (type.endsWith('[]')) {
    const items = Array.isArray(value) ? (value as unknown[]) : [];
    const setItem = (index: number, item: unknown) => onChange(items.map((old, i) => (i === index ? item : old)));
    return (
      <div className="space-y-2">
        {label}
        {items.map((item, index) => (
          <div key={index} className="flex gap-2">
            {base === 'boolean' ? (
              <input type="checkbox" checked={item === true} onChange={(e) => setItem(index, e.target.checked)} />
            ) : (
              <input
                type={isNumeric(base) ? 'number' : 'text'}
                step="any"
                value={String(item ?? '')}
                onChange={(e) => setItem(index, e.target.value)}
                className={inputClass}
              />
            )}
            <button
              type="button"
              aria-label="Remove item"
              onClick={() => onChange(items.filter((_, i) => i !== index))}
              className="px-3 py-2 text-red-600 hover:text-red-800"
            >
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => onChange([...items, base === 'boolean' ? false : ''])}
          className="text-sm text-blue-600 hover:text-blue-800"
        >
          + Add Item
        </button>
      </div>
    );
  }

  let input;
  if (isNumeric(type)) {
    input = (
      <input
        type="number"
        step="any"
        value={String(value ?? '')}
        onChange={(e) => onChange(e.target.value)}
        className={inputClass}
      />
    );
  } else if (type === 'date') {
    input = (
      <input
        type="datetime-local"
        value={toDateInput(value)}
        onChange={(e) => onChange(e.target.value ? new Date(`${e.target.value}Z`).toISOString() : null)}
        className={inputClass}
      />
    );
  } else if (type === 'blob') {
    input = (
      <input
        type="file"
        onChange={async (e) => {
          const file = e.target.files?.[0];
          if (file) onChange(await readBase64(file));
        }}
        className={inputClass}
      />
    );
  } else {
    // Until it is edited, a JSON field holds its parsed value.
    const text = type === 'json' && !isEdited && value !== undefined ? JSON.stringify(value, null, 2) : value;
    const shown = String(text ?? '');
    input = (
      <textarea
        rows={Math.min(8, Math.max(1, shown.split('\n').length, Math.ceil(shown.length / 80)))}
        value={shown}
        onChange={(e) => onChange(e.target.value)}
        className={`${inputClass} ${type === 'json' ? 'font-mono text-sm' : ''}`}
      />
    );
  }
  return (
    <label className="block">
      {label}
      {input}
    </label>
  );
}

function Relationships({ client, id }: { client: DatabaseClient; id: string }) {
  const [neighbors, setNeighbors] = useState<Neighbor[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    client.getNeighbors!(id).then(setNeighbors, (err) => setError(err.message));
  }, [client, id]);

  return (
    <div className="mt-6 border-t border-gray-200 pt-4">
      <h3 className="font-semibold mb-2">Relationships</h3>
      {error && <p className="text-sm text-red-700">{error}</p>}
      {!neighbors && !error && <p className="text-sm text-gray-600">Loading...</p>}
      {neighbors?.length === 0 && <p className="text-sm text-gray-600">None</p>}
      <ul className="space-y-1 max-h-60 overflow-y-auto">
        {neighbors?.map((n, i) => (
          <li key={i} className="text-sm truncate">
            <span className="font-mono text-purple-700">
              {n.direction === 'out' ? `—${n.edge}→` : `←${n.edge}—`}
            </span>{' '}
            <span className="font-medium">{n.type}</span>{' '}
            <span className="text-gray-600">{JSON.stringify(n.properties)}</span>
          </li>
        ))}
      </ul>
      {neighbors?.length === 100 && <p className="text-xs text-gray-600 mt-1">Showing the first 100.</p>}
    </div>
  );
}

const EXTRA: PropertyInfo = {
  name: 'Additional fields',
  dataType: ['json'],
  description: 'JSON object, such as {"author": "Ann"}',
};

export function ObjectModal({ client, collection, objectId, onClose, onSuccess }: ObjectModalProps) {
  const isEdit = objectId !== undefined;
  const [original, setOriginal] = useState<Record<string, unknown> | null>(isEdit ? null : {});
  const [changes, setChanges] = useState<Record<string, unknown>>({});
  const [extra, setExtra] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (objectId === undefined) return;
    client.getObject(collection, objectId).then(
      (object) => (object ? setOriginal(object) : setError('Object not found')),
      (err) => setError(err.message),
    );
  }, [client, collection, objectId]);

  const fields = useMemo(
    () => [
      ...(isEdit ? [] : (collection.createFields ?? [])),
      ...collection.properties
        .filter((p) => !p.readOnly)
        // Without a fixed schema, one object's value can differ from the usual type. Edit it as JSON.
        .map((p) => (matchesType(original?.[p.name], p.dataType[0]) ? p : { ...p, dataType: ['json'] })),
    ],
    [collection, isEdit, original],
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const object: Record<string, unknown> = {};
      for (const prop of fields) {
        if (prop.name in changes) object[prop.name] = toValue(prop, changes[prop.name]);
        else if (!isEdit && !collection.openSchema && prop.dataType[0] === 'boolean') object[prop.name] = false;
      }
      if (extra.trim()) {
        const parsed = parseJson(EXTRA.name, extra);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Additional fields must be a JSON object');
        }
        Object.assign(object, parsed);
      }
      if (isEdit) {
        // Only what changed is sent, so values the form cannot represent stay intact.
        if (Object.keys(object).length) await client.updateObject(collection, objectId, object);
      } else {
        const filled = Object.entries(object).filter(([, value]) => value !== null && value !== '');
        await client.createObject(collection, Object.fromEntries(filled));
      }
      onSuccess();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save object');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 text-gray-900">
      <div className="bg-white rounded-lg p-6 w-full max-w-2xl max-h-[90vh] overflow-y-auto">
        <h2 className="text-2xl font-bold mb-4">
          {isEdit ? 'Edit Object in' : 'Create New Object in'} {collection.name}
        </h2>
        {isEdit && <p className="text-xs text-gray-600 font-mono mb-4 break-all">{objectId}</p>}

        <form onSubmit={handleSubmit} className="space-y-4">
          {!original && !error && <div className="text-center py-8">Loading object data...</div>}
          {original &&
            fields.map((prop) => (
              <Field
                key={prop.name}
                prop={prop}
                isEdited={prop.name in changes}
                value={prop.name in changes ? changes[prop.name] : original[prop.name]}
                onChange={(value) => setChanges((prev) => ({ ...prev, [prop.name]: value }))}
              />
            ))}
          {original && collection.openSchema && (
            <Field prop={EXTRA} isEdited value={extra} onChange={(value) => setExtra(String(value))} />
          )}

          {error && (
            <div className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded">{error}</div>
          )}

          <div className="flex gap-2 justify-end">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 bg-gray-200 text-gray-700 rounded-md hover:bg-gray-300"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving || !original}
              className="px-4 py-2 bg-blue-600 text-white rounded-md hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? 'Saving...' : isEdit ? 'Update Object' : 'Create Object'}
            </button>
          </div>
        </form>

        {isEdit && (collection.kind === 'node' || collection.linked) && client.getNeighbors && (
          <Relationships client={client} id={objectId} />
        )}
      </div>
    </div>
  );
}
