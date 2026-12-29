import { HttpError, requestJson } from '../http';
import type { CollectionInfo, DatabaseClient, PropertyInfo, Provider, Row } from './types';
import { parseVectorQuery } from './util';

interface WeaviateProperty {
  name: string;
  dataType: string[];
  description?: string;
  nestedProperties?: WeaviateProperty[];
}

interface WeaviateClass {
  class: string;
  description?: string;
  properties?: WeaviateProperty[];
}

interface GraphQLResponse {
  data?: Record<string, Record<string, unknown> | null> | null;
  errors?: { message: string }[];
}

/** GraphQL needs sub-selections for structured types. Returns null for cross-references. */
function selection(prop: WeaviateProperty): string | null {
  const type = prop.dataType[0] ?? 'text';
  if (/^[A-Z]/.test(type)) return null;
  if (type === 'geoCoordinates') return `${prop.name} { latitude longitude }`;
  if (type === 'phoneNumber') return `${prop.name} { input internationalFormatted }`;
  if (type === 'object' || type === 'object[]') {
    const nested = (prop.nestedProperties ?? []).map(selection).filter(Boolean);
    return nested.length ? `${prop.name} { ${nested.join(' ')} }` : null;
  }
  return prop.name;
}

function toPropertyInfo(prop: WeaviateProperty): PropertyInfo {
  const type = prop.dataType[0] ?? 'text';
  const isReference = /^[A-Z]/.test(type);
  const structured = ['object', 'object[]', 'geoCoordinates', 'phoneNumber'].includes(type);
  return {
    name: prop.name,
    description: prop.description,
    dataType: structured ? ['json'] : prop.dataType,
    readOnly: isReference || undefined,
  };
}

const SCALAR_TYPES = ['text', 'int', 'number', 'boolean', 'date'];
const PROPERTY_TYPES = [...SCALAR_TYPES, ...SCALAR_TYPES.map((t) => `${t}[]`), 'blob'];

export const weaviate: Provider = {
  info: {
    id: 'weaviate',
    label: 'Weaviate',
    category: 'Vector',
    defaultUrl: 'http://localhost:8080',
    fields: ['apiKey'],
    sortable: true,
    searchModes: [
      { id: 'bm25', label: 'BM25 (keyword)', placeholder: 'Enter keywords...', usesProperties: true },
      { id: 'vector', label: 'Semantic (needs a vectorizer)', placeholder: 'Describe what you are looking for...' },
      { id: 'hybrid', label: 'Hybrid (keyword + semantic)', placeholder: 'Enter your search query...', usesProperties: true },
      { id: 'near', label: 'Nearest to a vector or object ID', placeholder: '[0.1, 0.2, ...] or an object ID' },
    ],
    queryLanguages: [
      { id: 'graphql', label: 'GraphQL', example: '{ Get { MyCollection(limit: 10) { _additional { id } } } }' },
    ],
    createCollection: { propertyTypes: PROPERTY_TYPES },
  },

  connect(connection): DatabaseClient {
    const headers: Record<string, string> = connection.apiKey
      ? { Authorization: `Bearer ${connection.apiKey}` }
      : {};
    const call = <T>(method: string, path: string, body?: unknown) =>
      requestJson<T>(method, `${connection.url}/v1${path}`, headers, body);

    const graphql = async (query: string) => {
      const response = await call<GraphQLResponse>('POST', '/graphql', { query });
      if (response.errors?.length) {
        throw new Error(response.errors.map((e) => e.message).join('; '));
      }
      return response.data ?? {};
    };

    const schemas = new Map<string, WeaviateClass>();
    const selectionFor = async (name: string) => {
      const schema = schemas.get(name) ?? (await call<WeaviateClass>('GET', `/schema/${name}`));
      schemas.set(name, schema);
      return (schema.properties ?? []).map(selection).filter(Boolean).join('\n');
    };

    const get = async (name: string, args: string[], additional: string): Promise<Row[]> => {
      const data = await graphql(`{
        Get {
          ${name}(${args.join(', ')}) {
            _additional { ${additional} }
            ${await selectionFor(name)}
          }
        }
      }`);
      return (data.Get?.[name] as Row[] | undefined) ?? [];
    };

    const count = async (name: string): Promise<number | null> => {
      try {
        const data = await graphql(`{ Aggregate { ${name} { meta { count } } } }`);
        const result = data.Aggregate?.[name] as { meta?: { count?: number } }[] | undefined;
        return result?.[0]?.meta?.count ?? null;
      } catch {
        // For example a multi-tenant collection, which cannot be counted as a whole.
        return null;
      }
    };

    return {
      async listCollections() {
        const { classes = [] } = await call<{ classes?: WeaviateClass[] }>('GET', '/schema');
        schemas.clear();
        classes.forEach((c) => schemas.set(c.class, c));
        return Promise.all(
          classes.map(
            async (c): Promise<CollectionInfo> => ({
              name: c.class,
              key: c.class,
              kind: 'collection',
              description: c.description,
              count: await count(c.class),
              properties: (c.properties ?? []).map(toPropertyInfo),
              canCreate: true,
            }),
          ),
        );
      },

      async getPage(collection, { limit, cursor, sort }) {
        const offset = (cursor as number | undefined) ?? 0;
        const args = [`limit: ${limit}`, `offset: ${offset}`];
        if (sort) args.push(`sort: { path: [${JSON.stringify(sort.property)}], order: ${sort.order} }`);
        const rows = await get(collection.name, args, 'id');
        return { rows, next: rows.length === limit ? offset + limit : null };
      },

      async getObject(collection, id) {
        try {
          const object = await call<{ properties?: Record<string, unknown> }>(
            'GET',
            `/objects/${collection.name}/${encodeURIComponent(id)}`,
          );
          return object.properties ?? {};
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) return null;
          throw error;
        }
      },

      async createObject(collection, object) {
        await call('POST', '/objects', { class: collection.name, properties: object });
      },

      async updateObject(collection, id, changes) {
        await call('PATCH', `/objects/${collection.name}/${encodeURIComponent(id)}`, {
          class: collection.name,
          properties: changes,
        });
      },

      async deleteObjects(collection, ids) {
        for (const id of ids) {
          await call('DELETE', `/objects/${collection.name}/${encodeURIComponent(id)}`);
        }
      },

      async createCollection({ name, description, properties }) {
        await call('POST', '/schema', {
          class: name.charAt(0).toUpperCase() + name.slice(1),
          description,
          properties: properties.map((p) => ({
            name: p.name,
            description: p.description,
            dataType: p.dataType,
          })),
        });
      },

      async deleteCollection(collection) {
        await call('DELETE', `/schema/${collection.name}`);
      },

      async search(collection, { mode, query, limit, properties }) {
        const text = JSON.stringify(query);
        const fields = properties?.length ? `, properties: ${JSON.stringify(properties)}` : '';
        let directive: string;
        if (mode === 'vector') {
          directive = `nearText: { concepts: [${text}] }`;
        } else if (mode === 'near') {
          const target = parseVectorQuery(query);
          directive =
            'id' in target
              ? `nearObject: { id: ${JSON.stringify(target.id)} }`
              : `nearVector: { vector: ${JSON.stringify(target.vector)} }`;
        } else {
          directive = `${mode === 'hybrid' ? 'hybrid' : 'bm25'}: { query: ${text}${fields} }`;
        }
        const usesDistance = mode === 'vector' || mode === 'near';
        const rows = await get(collection.name, [directive, `limit: ${limit}`], usesDistance ? 'id distance' : 'id score');
        return rows.map((row) => {
          const { id, score, distance } = row._additional;
          return {
            ...row,
            _additional: usesDistance ? { id, distance } : { id, score: Number(score) },
          };
        });
      },

      async runQuery(_language, query) {
        const data = await graphql(query);
        // Show a plain single-collection Get as a table; anything else as one JSON row.
        const lists = Object.values(data.Get ?? {});
        return Object.keys(data).length === 1 && lists.length === 1 && Array.isArray(lists[0])
          ? (lists[0] as Record<string, unknown>[])
          : [data];
      },
    };
  },
};
