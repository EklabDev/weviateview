import { requestJson } from '../http';
import type { CollectionInfo, DatabaseClient, Provider, Row } from './types';
import { inferProperties, parseVectorQuery } from './util';

type Metadata = Record<string, unknown>;

interface ChromaCollection {
  id: string;
  name: string;
  dimension?: number | null;
  metadata?: Metadata | null;
}

interface Records {
  ids: string[];
  documents?: (string | null)[] | null;
  metadatas?: (Metadata | null)[] | null;
}

const DOCUMENT = 'document';
const PAGE_SIZE = 100;

const toObject = (records: Records, i: number): Record<string, unknown> => ({
  [DOCUMENT]: records.documents?.[i] ?? null,
  ...(records.metadatas?.[i] ?? {}),
});

const toRows = (records: Records, distances?: (number | null)[]): Row[] =>
  records.ids.map((id, i) => ({
    ...toObject(records, i),
    _additional: { id, ...(distances ? { distance: distances[i] ?? undefined } : {}) },
  }));

export const chroma: Provider = {
  info: {
    id: 'chroma',
    label: 'Chroma',
    category: 'Vector',
    defaultUrl: 'http://localhost:8000',
    fields: ['apiKey', 'tenant', 'database'],
    sortable: false,
    searchModes: [
      { id: 'text', label: 'Text in document (case-sensitive)', placeholder: 'Enter text to find...' },
      { id: 'near', label: 'Nearest to a vector or record ID', placeholder: '[0.1, 0.2, ...] or a record ID' },
    ],
    queryLanguages: [],
    createCollection: { vector: { size: 'none', distances: ['l2', 'cosine', 'ip'] } },
  },

  connect(connection): DatabaseClient {
    const headers: Record<string, string> = connection.apiKey ? { 'x-chroma-token': connection.apiKey } : {};
    const tenant = encodeURIComponent(connection.tenant || 'default_tenant');
    const database = encodeURIComponent(connection.database || 'default_database');
    const base = `${connection.url}/api/v2/tenants/${tenant}/databases/${database}/collections`;
    const call = <T>(method: string, path: string, body?: unknown) =>
      requestJson<T>(method, `${base}${path}`, headers, body);

    // `key` is the collection's ID, which record operations need; dropping one uses its name.
    const getRecords = (key: string, body: Record<string, unknown>) =>
      call<Records>('POST', `/${key}/get`, { include: ['documents', 'metadatas'], ...body });

    return {
      async listCollections() {
        const all: ChromaCollection[] = [];
        for (;;) {
          const page = await call<ChromaCollection[]>('GET', `?limit=${PAGE_SIZE}&offset=${all.length}`);
          all.push(...page);
          if (page.length < PAGE_SIZE) break;
        }
        return Promise.all(
          all.map(async (c): Promise<CollectionInfo> => {
            const [count, sample] = await Promise.all([
              call<number>('GET', `/${c.id}/count`),
              getRecords(c.id, { limit: 50 }),
            ]);
            const metadata = inferProperties(sample.ids.map((_, i) => sample.metadatas?.[i] ?? {}));
            const description = c.metadata?.description;
            return {
              name: c.name,
              key: c.id,
              kind: 'collection',
              description: typeof description === 'string' ? description : undefined,
              count,
              properties: [
                { name: DOCUMENT, dataType: ['text'] },
                ...metadata.filter((p) => p.name !== DOCUMENT),
              ],
              createFields: [
                { name: '_id', dataType: ['text'], description: 'blank generates one' },
                {
                  name: '_vector',
                  dataType: ['json'],
                  description: c.dimension ? `array of ${c.dimension} numbers` : 'array of numbers',
                },
              ],
              openSchema: true,
              canCreate: true,
            };
          }),
        );
      },

      async getPage(collection, { limit, cursor }) {
        const offset = (cursor as number | undefined) ?? 0;
        const rows = toRows(await getRecords(collection.key, { limit, offset }));
        return { rows, next: rows.length === limit ? offset + limit : null };
      },

      async getObject(collection, id) {
        const records = await getRecords(collection.key, { ids: [id] });
        return records.ids.length ? toObject(records, 0) : null;
      },

      async createObject(collection, object) {
        const { _id, _vector, [DOCUMENT]: document, ...metadata } = object;
        if (!Array.isArray(_vector)) throw new Error('A vector is required, because Chroma servers do not create embeddings');
        const id = _id ? String(_id) : crypto.randomUUID();
        // Chroma ignores an add whose ID exists, which would look like a success.
        if (_id && (await this.getObject(collection, id))) throw new Error(`A record with ID ${id} already exists`);
        await call('POST', `/${collection.key}/add`, {
          ids: [id],
          embeddings: [_vector],
          documents: [document ?? null],
          metadatas: [Object.keys(metadata).length ? metadata : null],
        });
      },

      async updateObject(collection, id, changes) {
        const { [DOCUMENT]: document, ...metadata } = changes;
        await call('POST', `/${collection.key}/update`, {
          ids: [id],
          ...(document === undefined ? {} : { documents: [document] }),
          ...(Object.keys(metadata).length ? { metadatas: [metadata] } : {}),
        });
      },

      async deleteObjects(collection, ids) {
        await call('POST', `/${collection.key}/delete`, { ids });
      },

      async createCollection({ name, description, distance }) {
        await call('POST', '', {
          name,
          metadata: description ? { description } : undefined,
          configuration: { hnsw: { space: distance ?? 'l2' } },
        });
      },

      async deleteCollection(collection) {
        await call('DELETE', `/${encodeURIComponent(collection.name)}`);
      },

      async search(collection, { mode, query, limit }) {
        if (mode === 'text') {
          return toRows(await getRecords(collection.key, { limit, where_document: { $contains: query } }));
        }
        const target = parseVectorQuery(query);
        let vector: number[] | undefined;
        if ('id' in target) {
          const found = await call<{ embeddings?: number[][] | null }>('POST', `/${collection.key}/get`, {
            ids: [target.id],
            include: ['embeddings'],
          });
          vector = found.embeddings?.[0];
          if (!vector) throw new Error(`No record with ID ${target.id}`);
        } else {
          vector = target.vector;
        }
        const result = await call<{
          ids: string[][];
          documents?: (string | null)[][] | null;
          metadatas?: (Metadata | null)[][] | null;
          distances?: (number | null)[][] | null;
        }>('POST', `/${collection.key}/query`, {
          query_embeddings: [vector],
          n_results: limit,
          include: ['documents', 'metadatas', 'distances'],
        });
        return toRows(
          { ids: result.ids[0] ?? [], documents: result.documents?.[0], metadatas: result.metadatas?.[0] },
          result.distances?.[0] ?? [],
        );
      },
    };
  },
};
