import { invoke, isTauri } from '@tauri-apps/api/core';
import type { CollectionInfo, DatabaseClient, PropertyInfo, Provider, Row } from './types';
import { parseVectorQuery, quoteIdentifier } from './util';

interface Field {
  name: string;
  type: string;
  dimensions: number | null;
}

const EDITABLE = ['text', 'int', 'number', 'boolean'];
/** Can be filled in when creating a row, but have no literal to use in an update. */
const CREATE_ONLY = /^(blob|date|json|\w+\[\])$/;

/** Row IDs go into the filter itself, so only digits are accepted. */
function rowFilter(ids: string[]): string {
  if (!ids.every((id) => /^\d+$/.test(id))) throw new Error('Row IDs are whole numbers');
  return `_rowid IN (${ids.join(', ')})`;
}

const quote = (text: string) => `'${text.replace(/'/g, "''")}'`;
const literal = (value: unknown) => (typeof value === 'string' ? quote(value) : String(value));

const toRow = ({ _rowid, _distance, ...fields }: Record<string, unknown>): Row => ({
  ...fields,
  _additional: { id: String(_rowid), ...(typeof _distance === 'number' ? { distance: _distance } : {}) },
});

export const lancedb: Provider = {
  info: {
    id: 'lancedb',
    label: 'LanceDB (local folder)',
    category: 'Multimodal',
    defaultUrl: '',
    isFolder: true,
    fields: [],
    sortable: false,
    searchModes: [
      { id: 'text', label: 'Contains text', placeholder: 'Enter text to find...', usesProperties: true },
      { id: 'near', label: 'Nearest to a vector or row ID', placeholder: '[0.1, 0.2, ...] or a row ID' },
    ],
    queryLanguages: [],
    createCollection: {
      propertyTypes: ['text', 'int', 'number', 'boolean', 'date', 'blob', 'text[]', 'int[]', 'number[]'],
      vector: { size: 'optional', distances: [] },
    },
  },

  connect(connection): DatabaseClient {
    const call = <T>(action: string, table = '', parameters: Record<string, unknown> = {}) => {
      if (!isTauri()) throw new Error('LanceDB is only available in the desktop app');
      return invoke<T>('lance_request', { request: { path: connection.url, table, action, ...parameters } });
    };

    const rows = async (table: string, parameters: { filter?: string; limit: number; offset?: number }) =>
      (await call<Record<string, unknown>[]>('rows', table, { offset: 0, ...parameters })).map(toRow);

    const vectorColumn = async (table: string) => {
      const tables = await call<{ name: string; fields: Field[] }[]>('tables');
      const column = tables.find((t) => t.name === table)?.fields.find((f) => f.dimensions);
      if (!column) throw new Error('This table has no vector column');
      return column.name;
    };

    return {
      async listCollections() {
        const tables = await call<{ name: string; count: number; fields: Field[] }[]>('tables');
        return tables.map(({ name, count, fields }): CollectionInfo => {
          const vectors = fields.filter((f) => f.dimensions);
          const others = fields.filter((f) => !f.dimensions);
          return {
            name,
            key: name,
            kind: 'collection',
            count,
            description: vectors.map((f) => `${f.name}: ${f.dimensions} dimensions`).join('; '),
            properties: others.map(
              (f): PropertyInfo => ({
                name: f.name,
                dataType: [f.type],
                readOnly: !EDITABLE.includes(f.type) || undefined,
              }),
            ),
            createFields: [
              ...vectors.map((f) => ({
                name: f.name,
                dataType: ['json'],
                description: `array of ${f.dimensions} numbers`,
              })),
              ...others.filter((f) => CREATE_ONLY.test(f.type)).map((f) => ({ name: f.name, dataType: [f.type] })),
            ],
            canCreate: true,
          };
        });
      },

      async getPage(collection, { limit, cursor }) {
        const offset = (cursor as number | undefined) ?? 0;
        const page = await rows(collection.name, { limit, offset });
        return { rows: page, next: page.length === limit ? offset + limit : null };
      },

      async getObject(collection, id) {
        const [row] = await rows(collection.name, { filter: rowFilter([id]), limit: 1 });
        if (!row) return null;
        const { _additional, ...fields } = row;
        return fields;
      },

      async createObject(collection, object) {
        await call('add', collection.name, { row: object });
      },

      async updateObject(collection, id, changes) {
        await call('update', collection.name, {
          filter: rowFilter([id]),
          changes: Object.entries(changes).map(([name, value]) => [name, literal(value)]),
        });
      },

      async deleteObjects(collection, ids) {
        await call('delete', collection.name, { filter: rowFilter(ids) });
      },

      async createCollection({ name, properties, vectorSize }) {
        await call('create', name, {
          fields: properties.map((p) => ({ name: p.name, type: p.dataType[0] })),
          vectorSize,
        });
      },

      async deleteCollection(collection) {
        await call('drop', collection.name);
      },

      async search(collection, { mode, query, limit, properties }) {
        if (mode === 'text') {
          const fields = collection.properties
            .filter((p) => p.dataType[0] === 'text' && (!properties || properties.includes(p.name)))
            .map((p) => `contains(lower(${quoteIdentifier(p.name)}), ${quote(query.toLowerCase())})`);
          if (!fields.length) throw new Error('None of the selected columns contain text');
          return rows(collection.name, { filter: fields.join(' OR '), limit });
        }
        const column = await vectorColumn(collection.name);
        const target = parseVectorQuery(query);
        const vector =
          'id' in target
            ? await call<number[] | null>('vector', collection.name, { column, filter: rowFilter([target.id]) })
            : target.vector;
        if (!vector) throw new Error('There is no row with that ID and a vector');
        const found = await call<Record<string, unknown>[]>('nearest', collection.name, { column, vector, limit });
        return found.map(toRow);
      },
    };
  },
};
