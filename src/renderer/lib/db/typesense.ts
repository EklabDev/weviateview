import { HttpError, requestJson } from '../http';
import type { CollectionInfo, DatabaseClient, PropertyInfo, Provider, Row } from './types';
import { parseVectorQuery } from './util';

type Document = Record<string, unknown>;

interface Field {
  name: string;
  type: string;
  sort?: boolean;
  num_dim?: number;
}

interface Collection {
  name: string;
  num_documents: number;
  fields: Field[];
}

interface SearchResult {
  hits?: { document: Document; text_match?: number; vector_distance?: number }[];
  error?: string;
}

const TYPES: Record<string, string> = {
  string: 'text',
  'string*': 'text',
  int32: 'int',
  int64: 'int',
  float: 'number',
  bool: 'boolean',
  object: 'json',
  image: 'blob',
};

const NEW_TYPES: Record<string, string> = { text: 'string', int: 'int64', number: 'float', boolean: 'bool' };

const isVector = (field: Field) => Boolean(field.num_dim);

function toPropertyInfo(field: Field): PropertyInfo {
  const isList = field.type.endsWith('[]');
  const type = TYPES[field.type.replace('[]', '')];
  const known = type && (type !== 'json' || !isList) ? `${type}${isList ? '[]' : ''}` : 'json';
  return { name: field.name, dataType: [known], sortable: field.sort ?? false };
}

const toRow = ({ id, ...fields }: Document, extra: Partial<Row['_additional']> = {}): Row => ({
  ...fields,
  _additional: { id: String(id), ...extra },
});

export const typesense: Provider = {
  info: {
    id: 'typesense',
    label: 'Typesense',
    category: 'Search',
    defaultUrl: 'http://localhost:8108',
    fields: ['apiKey'],
    required: ['apiKey'],
    sortable: true,
    searchModes: [
      { id: 'text', label: 'Full text (typo-tolerant)', placeholder: 'Enter words to find...', usesProperties: true },
      { id: 'near', label: 'Nearest to a vector or document ID', placeholder: '[0.1, 0.2, ...] or a document ID' },
    ],
    queryLanguages: [],
    createCollection: {
      propertyTypes: ['text', 'int', 'number', 'boolean', 'text[]', 'int[]', 'number[]'],
      vector: { size: 'optional', distances: ['cosine', 'ip'] },
    },
  },

  connect(connection): DatabaseClient {
    const headers = { 'X-TYPESENSE-API-KEY': connection.apiKey ?? '' };
    const call = <T>(method: string, path: string, body?: unknown) =>
      requestJson<T>(method, `${connection.url}${path}`, headers, body);
    const at = (name: string) => `/collections/${encodeURIComponent(name)}`;
    const getFields = async (name: string) => (await call<Collection>('GET', at(name))).fields;

    const find = async (name: string, fields: Field[], parameters: Record<string, unknown>) => {
      // multi_search takes its parameters in the body, where long vectors fit.
      const { results } = await call<{ results: SearchResult[] }>('POST', '/multi_search', {
        searches: [
          { collection: name, exclude_fields: fields.filter(isVector).map((f) => f.name).join(','), ...parameters },
        ],
      });
      if (results[0].error) throw new Error(results[0].error);
      return results[0].hits ?? [];
    };

    const getDocument = async (name: string, id: string) => {
      try {
        return await call<Document>('GET', `${at(name)}/documents/${encodeURIComponent(id)}`);
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
    };

    return {
      async listCollections() {
        const collections = await call<Collection[]>('GET', '/collections');
        return collections.map((c): CollectionInfo => {
          const vectors = c.fields.filter(isVector);
          return {
            name: c.name,
            key: c.name,
            kind: 'collection',
            count: c.num_documents,
            description: vectors.map((f) => `${f.name}: ${f.num_dim} dimensions`).join('; '),
            // Names with wildcards are rules for detecting fields, not fields.
            properties: c.fields.filter((f) => !isVector(f) && !f.name.includes('*')).map(toPropertyInfo),
            createFields: [
              { name: 'id', dataType: ['text'], description: 'blank generates one' },
              ...vectors.map((f) => ({
                name: f.name,
                dataType: ['json'],
                description: `array of ${f.num_dim} numbers`,
              })),
            ],
            openSchema: true,
            canCreate: true,
          };
        });
      },

      async getPage(collection, { limit, cursor, sort }) {
        const offset = (cursor as number | undefined) ?? 0;
        const hits = await find(collection.name, await getFields(collection.name), {
          q: '*',
          offset,
          limit,
          ...(sort ? { sort_by: `${sort.property}:${sort.order}` } : {}),
        });
        return { rows: hits.map((h) => toRow(h.document)), next: hits.length === limit ? offset + limit : null };
      },

      async getObject(collection, id) {
        const document = await getDocument(collection.name, id);
        if (!document) return null;
        const { id: _id, ...fields } = document;
        return fields;
      },

      async createObject(collection, object) {
        await call('POST', `${at(collection.name)}/documents`, object);
      },

      async updateObject(collection, id, changes) {
        if (Object.values(changes).some((value) => value && typeof value === 'object' && !Array.isArray(value))) {
          // An update merges nested objects, so keys removed in the form would survive. Replace the document.
          const document = await getDocument(collection.name, id);
          if (!document) throw new Error(`There is no document with ID ${id}`);
          await call('POST', `${at(collection.name)}/documents?action=upsert`, { ...document, ...changes });
          return;
        }
        await call('PATCH', `${at(collection.name)}/documents/${encodeURIComponent(id)}`, changes);
      },

      async deleteObjects(collection, ids) {
        for (const id of ids) await call('DELETE', `${at(collection.name)}/documents/${encodeURIComponent(id)}`);
      },

      async createCollection({ name, properties, vectorSize, distance }) {
        const fields: Record<string, unknown>[] = properties.map((p) => {
          const type = p.dataType[0];
          const isList = type.endsWith('[]');
          return {
            name: p.name,
            type: `${NEW_TYPES[type.replace('[]', '')]}${isList ? '[]' : ''}`,
            optional: true,
            ...(isList ? {} : { sort: true }),
          };
        });
        if (vectorSize) {
          fields.push({ name: 'vector', type: 'float[]', num_dim: vectorSize, vec_dist: distance, optional: true });
        }
        await call('POST', '/collections', { name, fields });
      },

      async deleteCollection(collection) {
        await call('DELETE', at(collection.name));
      },

      async search(collection, { mode, query, limit, properties }) {
        const fields = await getFields(collection.name);
        if (mode === 'text') {
          const searched = fields
            .filter((f) => /^string/.test(f.type) && !f.name.includes('*'))
            .map((f) => f.name)
            .filter((name) => !properties || properties.includes(name));
          if (!searched.length) throw new Error('None of the selected fields contain text');
          const hits = await find(collection.name, fields, { q: query, query_by: searched.join(','), limit });
          return hits.map((h) => toRow(h.document));
        }
        const field = fields.find(isVector)?.name;
        if (!field) throw new Error('This collection has no vector field');
        const target = parseVectorQuery(query);
        const vector = 'id' in target ? (await getDocument(collection.name, target.id))?.[field] : target.vector;
        if (!Array.isArray(vector)) throw new Error('There is no document with that ID and a vector');
        const hits = await find(collection.name, fields, {
          q: '*',
          vector_query: `${field}:([${vector.join(',')}], k:${limit})`,
          limit,
        });
        return hits.map((h) => toRow(h.document, { distance: h.vector_distance }));
      },
    };
  },
};
