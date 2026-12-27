import { basicAuth, HttpError, requestJson } from '../http';
import type { CollectionInfo, DatabaseClient, PropertyInfo, Provider, Row } from './types';
import { parseVectorQuery } from './util';

type Source = Record<string, unknown>;

interface Hit {
  _id: string;
  _score?: number | null;
  _source?: Source;
}

interface FieldMapping {
  type?: string;
  dimension?: number;
  fields?: Record<string, { type?: string }>;
}

const TYPES: Record<string, string> = {
  text: 'text',
  keyword: 'text',
  long: 'int',
  integer: 'int',
  short: 'int',
  byte: 'int',
  double: 'number',
  float: 'number',
  half_float: 'number',
  boolean: 'boolean',
  binary: 'blob',
  object: 'json',
  nested: 'json',
};

const NEW_TYPES: Record<string, FieldMapping> = {
  // The keyword copy is what makes a text field sortable.
  text: { type: 'text', fields: { keyword: { type: 'keyword' } } },
  int: { type: 'long' },
  number: { type: 'double' },
  boolean: { type: 'boolean' },
  date: { type: 'date' },
  blob: { type: 'binary' },
};

/** The field to sort by, or null: text can only be sorted through a keyword copy. */
function sortField(name: string, mapping: FieldMapping): string | null {
  if (mapping.type !== 'text') return ['binary', undefined, 'object', 'nested'].includes(mapping.type) ? null : name;
  const copy = Object.entries(mapping.fields ?? {}).find(([, f]) => f.type === 'keyword');
  return copy ? `${name}.${copy[0]}` : null;
}

export const opensearch: Provider = {
  info: {
    id: 'opensearch',
    label: 'OpenSearch',
    category: 'Search',
    defaultUrl: 'http://localhost:9200',
    fields: ['username', 'password'],
    sortable: true,
    searchModes: [
      { id: 'text', label: 'Full text', placeholder: 'Enter words to find...', usesProperties: true },
      { id: 'near', label: 'Nearest to a vector or document ID', placeholder: '[0.1, 0.2, ...] or a document ID' },
    ],
    queryLanguages: [{ id: 'sql', label: 'SQL (read-only)', example: 'SELECT * FROM `my-index` LIMIT 25' }],
    createCollection: {
      propertyTypes: Object.keys(NEW_TYPES),
      vector: { size: 'optional', distances: ['l2', 'cosinesimil', 'innerproduct'] },
    },
  },

  connect(connection): DatabaseClient {
    const headers: Record<string, string> =
      connection.username || connection.password
        ? { Authorization: basicAuth(connection.username || 'admin', connection.password) }
        : {};
    const call = <T>(method: string, path: string, body?: unknown) =>
      requestJson<T>(method, `${connection.url}${path}`, headers, body);
    const at = (index: string) => `/${encodeURIComponent(index)}`;

    const getMapping = async (index: string) => {
      const response = await call<Record<string, { mappings: { properties?: Record<string, FieldMapping> } }>>(
        'GET',
        `${at(index)}/_mapping`,
      );
      return Object.entries(response[index]?.mappings.properties ?? {});
    };
    const vectorsIn = (mapping: [string, FieldMapping][]) => mapping.filter(([, f]) => f.type === 'knn_vector');

    /** Searches an index and leaves vectors out of the results. */
    const find = async (index: string, mapping: [string, FieldMapping][], body: Record<string, unknown>) => {
      const { hits } = await call<{ hits: { hits: Hit[] } }>('POST', `${at(index)}/_search`, {
        _source: { excludes: vectorsIn(mapping).map(([field]) => field) },
        ...body,
      });
      return hits.hits;
    };
    const toRow = (hit: Hit, withScore = false): Row => ({
      ...hit._source,
      _additional: { id: hit._id, ...(withScore ? { score: hit._score ?? undefined } : {}) },
    });

    const getSource = async (index: string, id: string, options = '') => {
      try {
        const hit = await call<Hit>('GET', `${at(index)}/_doc/${encodeURIComponent(id)}${options}`);
        return hit._source ?? null;
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) return null;
        throw error;
      }
    };

    return {
      async listCollections() {
        const indices = await call<{ index: string; 'docs.count': string | null }[]>(
          'GET',
          '/_cat/indices?format=json&expand_wildcards=open&s=index',
        );
        return Promise.all(
          indices
            .filter(({ index }) => !index.startsWith('.') && !index.startsWith('top_queries-'))
            .map(async ({ index, 'docs.count': count }): Promise<CollectionInfo> => {
              const mapping = await getMapping(index);
              const vectors = vectorsIn(mapping);
              const sample = await find(index, mapping, { size: 50 });
              return {
                name: index,
                key: index,
                kind: 'collection',
                count: count === null ? null : Number(count),
                description: vectors.map(([field, f]) => `${field}: ${f.dimension} dimensions`).join('; '),
                properties: mapping
                  .filter(([, f]) => f.type !== 'knn_vector')
                  .map(([field, f]): PropertyInfo => {
                    const type = TYPES[f.type ?? 'object'];
                    // Any field may hold several values, which the mapping does not say.
                    const isList = type !== 'json' && sample.some((hit) => Array.isArray(hit._source?.[field]));
                    return {
                      name: field,
                      dataType: [type ? `${type}${isList ? '[]' : ''}` : (f.type ?? 'json')],
                      // Others, dates included, depend on formats that this app does not know.
                      readOnly: !type || undefined,
                      sortable: sortField(field, f) !== null,
                    };
                  }),
                createFields: [
                  { name: '_id', dataType: ['text'], description: 'blank generates one' },
                  ...vectors.map(([field, f]) => ({
                    name: field,
                    dataType: ['json'],
                    description: `array of ${f.dimension} numbers`,
                  })),
                ],
                openSchema: true,
                canCreate: true,
              };
            }),
        );
      },

      async getPage(collection, { limit, cursor, sort }) {
        const from = (cursor as number | undefined) ?? 0;
        const mapping = await getMapping(collection.name);
        const field = sort && sortField(sort.property, mapping.find(([n]) => n === sort.property)?.[1] ?? {});
        const hits = await find(collection.name, mapping, {
          from,
          size: limit,
          sort: [...(field ? [{ [field]: { order: sort.order } }] : []), '_doc'],
        });
        return { rows: hits.map((hit) => toRow(hit)), next: hits.length === limit ? from + limit : null };
      },

      getObject: (collection, id) => getSource(collection.name, id),

      async createObject(collection, object) {
        const { _id, ...source } = object;
        // _create refuses an ID that exists, where _doc would replace the document.
        const path = _id ? `/_create/${encodeURIComponent(String(_id))}` : '/_doc';
        await call('POST', `${at(collection.name)}${path}?refresh=true`, source);
      },

      async updateObject(collection, id, changes) {
        // A plain partial update merges nested objects, so keys removed in the form would survive.
        await call('POST', `${at(collection.name)}/_update/${encodeURIComponent(id)}?refresh=true`, {
          script: {
            lang: 'painless',
            source: 'for (entry in params.changes.entrySet()) { ctx._source[entry.getKey()] = entry.getValue() }',
            params: { changes },
          },
        });
      },

      async deleteObjects(collection, ids) {
        await call('POST', `${at(collection.name)}/_delete_by_query?refresh=true`, {
          query: { ids: { values: ids } },
        });
      },

      async createCollection({ name, properties, vectorSize, distance }) {
        const fields: Record<string, unknown> = Object.fromEntries(
          properties.map((p) => [p.name, NEW_TYPES[p.dataType[0]]]),
        );
        if (vectorSize) fields.vector = { type: 'knn_vector', dimension: vectorSize, space_type: distance };
        await call('PUT', at(name), {
          ...(vectorSize ? { settings: { index: { knn: true } } } : {}),
          mappings: { properties: fields },
        });
      },

      async deleteCollection(collection) {
        await call('DELETE', at(collection.name));
      },

      async search(collection, { mode, query, limit, properties }) {
        const mapping = await getMapping(collection.name);
        if (mode === 'text') {
          const hits = await find(collection.name, mapping, {
            size: limit,
            query: { multi_match: { query, fields: properties ?? ['*'], lenient: true } },
          });
          return hits.map((hit) => toRow(hit, true));
        }
        const field = vectorsIn(mapping)[0]?.[0];
        if (!field) throw new Error('This index has no vector field');
        const target = parseVectorQuery(query);
        const vector = 'id' in target ? (await getSource(collection.name, target.id))?.[field] : target.vector;
        if (!vector) throw new Error('There is no document with that ID and a vector');
        const hits = await find(collection.name, mapping, {
          size: limit,
          query: { knn: { [field]: { vector, k: limit } } },
        });
        return hits.map((hit) => toRow(hit, true));
      },

      async runQuery(_language, query) {
        const { schema, datarows } = await call<{
          schema: { name: string; alias?: string }[];
          datarows: unknown[][];
        }>('POST', '/_plugins/_sql', { query });
        return datarows.map((row) => Object.fromEntries(schema.map((c, i) => [c.alias ?? c.name, row[i]])));
      },
    };
  },
};
