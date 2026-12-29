import { basicAuth, HttpError, requestJson } from '../http';
import type { CollectionInfo, DatabaseClient, Neighbor, PropertyInfo, Provider, Row } from './types';
import { inferProperties } from './util';

type Document = Record<string, unknown>;

interface CursorResponse {
  result: Document[];
  hasMore: boolean;
  id?: string;
}

const EDGE_COLLECTION = 3;
const MAX_QUERY_ROWS = 1000;

const ENDPOINTS: PropertyInfo[] = ['_from', '_to'].map((name) => ({
  name,
  dataType: ['text'],
  description: 'collection/key',
}));

/** Drops the fields ArangoDB manages itself. */
const ownFields = ({ _id, _key, _rev, ...fields }: Document) => fields;

const toRow = (document: Document): Row => ({
  ...ownFields(document),
  _additional: { id: String(document._id) },
});

/** IDs look like collection/key; each part is escaped on its own. */
const idPath = (id: string) => id.split('/').map(encodeURIComponent).join('/');

export const arangodb: Provider = {
  info: {
    id: 'arangodb',
    label: 'ArangoDB',
    category: 'Multi-model',
    defaultUrl: 'http://localhost:8529',
    fields: ['username', 'password', 'database'],
    sortable: true,
    keepsDanglingLinks: true,
    searchModes: [
      { id: 'text', label: 'Contains text', placeholder: 'Enter text to find...', usesProperties: true },
    ],
    queryLanguages: [{ id: 'aql', label: 'AQL', example: 'FOR doc IN myCollection LIMIT 25 RETURN doc' }],
    createCollection: { kinds: ['document', 'edge'] },
  },

  connect(connection): DatabaseClient {
    const headers = { Authorization: basicAuth(connection.username || 'root', connection.password) };
    const base = `${connection.url}/_db/${encodeURIComponent(connection.database || '_system')}/_api`;
    const call = <T>(method: string, path: string, body?: unknown) =>
      requestJson<T>(method, `${base}${path}`, headers, body);

    const aql = async (query: string, bindVars: Document = {}) => {
      const page = await call<CursorResponse>('POST', '/cursor', { query, bindVars, batchSize: MAX_QUERY_ROWS });
      // Only the first batch is shown, so free the rest on the server.
      if (page.hasMore && page.id) await call('DELETE', `/cursor/${page.id}`);
      return page.result;
    };

    const collections = async () =>
      (await call<{ result: { name: string; type: number }[] }>('GET', '/collection?excludeSystem=true')).result;

    return {
      async listCollections() {
        return Promise.all(
          (await collections()).map(async ({ name, type }): Promise<CollectionInfo> => {
            const isEdge = type === EDGE_COLLECTION;
            const [{ count }, sample] = await Promise.all([
              call<{ count: number }>('GET', `/collection/${encodeURIComponent(name)}/count`),
              aql('FOR doc IN @@name LIMIT 50 RETURN doc', { '@name': name }),
            ]);
            const properties = inferProperties(sample.map(ownFields)).filter((p) => !/^_(from|to)$/.test(p.name));
            return {
              name,
              key: name,
              kind: isEdge ? 'edge' : 'document',
              count,
              properties: [...(isEdge ? ENDPOINTS.map((p) => ({ ...p, readOnly: true })) : []), ...properties],
              createFields: [
                { name: '_key', dataType: ['text'], description: 'blank generates one' },
                ...(isEdge ? ENDPOINTS : []),
              ],
              openSchema: true,
              canCreate: true,
              linked: !isEdge,
            };
          }),
        );
      },

      async getPage(collection, { limit, cursor, sort }) {
        const offset = (cursor as number | undefined) ?? 0;
        const documents = await aql(
          `FOR doc IN @@name SORT ${sort ? `doc[@sort] ${sort.order.toUpperCase()}, ` : ''}doc._key
           LIMIT @offset, @limit RETURN doc`,
          { '@name': collection.name, offset, limit, ...(sort ? { sort: sort.property } : {}) },
        );
        return { rows: documents.map(toRow), next: documents.length === limit ? offset + limit : null };
      },

      async getObject(_collection, id) {
        try {
          return ownFields(await call<Document>('GET', `/document/${idPath(id)}`));
        } catch (error) {
          if (error instanceof HttpError && error.status === 404) return null;
          throw error;
        }
      },

      async createObject(collection, object) {
        await call('POST', `/document/${encodeURIComponent(collection.name)}`, object);
      },

      async updateObject(_collection, id, changes) {
        // By default nested objects would be merged, so keys removed in the form would survive.
        await call('PATCH', `/document/${idPath(id)}?mergeObjects=false`, changes);
      },

      async deleteObjects(_collection, ids) {
        for (const id of ids) await call('DELETE', `/document/${idPath(id)}`);
      },

      async createCollection({ name, kind }) {
        await call('POST', '/collection', { name, type: kind === 'edge' ? EDGE_COLLECTION : 2 });
      },

      async deleteCollection(collection) {
        await call('DELETE', `/collection/${encodeURIComponent(collection.name)}`);
      },

      async search(collection, { query, limit, properties }) {
        const fields = properties ?? collection.properties.filter((p) => !p.readOnly).map((p) => p.name);
        const documents = await aql(
          `FOR doc IN @@name
             FILTER LENGTH(FOR field IN @fields FILTER CONTAINS(LOWER(TO_STRING(doc[field])), LOWER(@query)) RETURN 1) > 0
             LIMIT @limit RETURN doc`,
          { '@name': collection.name, fields, query, limit },
        );
        return documents.map(toRow);
      },

      async runQuery(_language, query) {
        // AQL can return plain values, which need a column to be shown in.
        const rows: unknown[] = await aql(query);
        return rows.map((row) =>
          row && typeof row === 'object' && !Array.isArray(row) ? (row as Document) : { value: row },
        );
      },

      async getNeighbors(id) {
        const edges = (await collections()).filter((c) => c.type === EDGE_COLLECTION).map((c) => c.name);
        if (!edges.length) return [];
        const found = await aql(
          `FOR vertex, edge IN 1..1 ANY @id ${edges.map((_, i) => `@@edge${i}`).join(', ')}
             LIMIT 100 RETURN { vertex, edge }`,
          { id, ...Object.fromEntries(edges.map((name, i) => [`@edge${i}`, name])) },
        );
        return found.map(({ vertex, edge }): Neighbor => {
          const { _id, _from, _to } = edge as Record<string, string>;
          const other = _from === id ? _to : _from;
          return {
            edge: _id.split('/')[0],
            direction: _from === id ? 'out' : 'in',
            id: other,
            type: other.split('/')[0],
            properties: vertex ? ownFields(vertex as Document) : { missing: true },
          };
        });
      },
    };
  },
};
