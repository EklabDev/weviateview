import { requestJson } from '../http';
import type { CollectionInfo, DatabaseClient, Provider, Row } from './types';
import { inferProperties, parseVectorQuery } from './util';

type Metadata = Record<string, unknown>;

interface Index {
  name: string;
  dimension?: number;
  metric: string;
  host: string;
  status?: { ready?: boolean };
}

interface Vector {
  id: string;
  values?: number[];
  metadata?: Metadata;
  score?: number;
}

interface Target {
  index: string;
  host: string;
  namespace: string;
  isEmpty: boolean;
}

/** The most IDs that Pinecone lists at once. */
const MAX_LIST = 100;

const toRow = ({ id, metadata, score }: Vector): Row => ({
  ...metadata,
  _additional: { id, ...(score === undefined ? {} : { score }) },
});

export const pinecone: Provider = {
  info: {
    id: 'pinecone',
    label: 'Pinecone (serverless)',
    category: 'Vector',
    defaultUrl: 'https://api.pinecone.io',
    fields: ['apiKey'],
    required: ['apiKey'],
    sortable: false,
    searchModes: [
      { id: 'near', label: 'Nearest to a vector or record ID', placeholder: '[0.1, 0.2, ...] or a record ID' },
    ],
    queryLanguages: [],
    createCollection: { vector: { size: 'required', distances: ['cosine', 'dotproduct', 'euclidean'] } },
  },

  connect(connection): DatabaseClient {
    const headers = { 'Api-Key': connection.apiKey ?? '', 'X-Pinecone-API-Version': '2025-04' };
    const control = <T>(method: string, path: string, body?: unknown) =>
      requestJson<T>(method, `${connection.url}${path}`, headers, body);
    const data = <T>(host: string, method: string, path: string, body?: unknown) =>
      requestJson<T>(method, `${host}${path}`, headers, body);

    // Each index has its own address, which comes without a scheme.
    const scheme = connection.url.startsWith('http://') ? 'http://' : 'https://';
    const withScheme = (host: string) => (/^https?:\/\//.test(host) ? host : `${scheme}${host}`);

    const targetOf = (collection: CollectionInfo) => JSON.parse(collection.key) as Target;

    const fetchVectors = async ({ host, namespace }: Target, ids: string[]) => {
      if (!ids.length) return [];
      const query = new URLSearchParams([...ids.map((id) => ['ids', id]), ['namespace', namespace]]);
      const { vectors } = await data<{ vectors: Record<string, Vector> }>(host, 'GET', `/vectors/fetch?${query}`);
      return ids.flatMap((id) => vectors[id] ?? []);
    };

    const list = async (target: Target, limit: number, token?: string) => {
      const query = new URLSearchParams({ namespace: target.namespace, limit: String(Math.min(limit, MAX_LIST)) });
      if (token) query.set('paginationToken', token);
      const { vectors = [], pagination } = await data<{ vectors?: { id: string }[]; pagination?: { next?: string } }>(
        target.host,
        'GET',
        `/vectors/list?${query}`,
      );
      return {
        vectors: await fetchVectors(target, vectors.map((v) => v.id)),
        next: pagination?.next || null,
      };
    };

    const describe = async (index: Index): Promise<CollectionInfo[]> => {
      const host = withScheme(index.host);
      const base = {
        kind: 'collection' as const,
        description: `${index.dimension ?? 'sparse'} dimensions, ${index.metric}`,
        openSchema: true,
        createFields: [
          { name: '_id', dataType: ['text'], description: 'blank generates one' },
          { name: '_vector', dataType: ['json'], description: `array of ${index.dimension} numbers` },
        ],
      };
      const keyFor = (namespace: string, isEmpty: boolean) =>
        JSON.stringify({ index: index.name, host, namespace, isEmpty } satisfies Target);

      if (index.status?.ready === false) {
        return [{ ...base, name: `${index.name} (starting up)`, key: keyFor('', true), count: null, properties: [] }];
      }
      const stats = await data<{ namespaces?: Record<string, { vectorCount?: number }> }>(
        host,
        'POST',
        '/describe_index_stats',
        {},
      );
      const namespaces = Object.entries(stats.namespaces ?? {}).filter(([, n]) => n.vectorCount);
      if (!namespaces.length) {
        return [
          {
            ...base,
            name: index.name,
            key: keyFor('', true),
            count: 0,
            properties: [],
            canCreate: true,
            deleteNote: 'This index is empty. The index itself will be deleted from your Pinecone project.',
          },
        ];
      }
      return Promise.all(
        namespaces.map(async ([namespace, { vectorCount }]) => {
          const key = keyFor(namespace, false);
          const sample = await list(JSON.parse(key) as Target, 50);
          const label = namespace === '' || namespace === '__default__' ? '' : ` / ${namespace}`;
          return {
            ...base,
            name: `${index.name}${label}`,
            key,
            count: vectorCount ?? null,
            properties: inferProperties(sample.vectors.map((v) => v.metadata ?? {})),
            canCreate: true,
            deleteNote:
              'Every record in this namespace is deleted. The index stays, and can be deleted once it is empty.',
          };
        }),
      );
    };

    return {
      async listCollections() {
        const { indexes = [] } = await control<{ indexes?: Index[] }>('GET', '/indexes');
        return (await Promise.all(indexes.map(describe))).flat();
      },

      async getPage(collection, { limit, cursor }) {
        const page = await list(targetOf(collection), limit, cursor as string | undefined);
        return { rows: page.vectors.map(toRow), next: page.next };
      },

      async getObject(collection, id) {
        const [vector] = await fetchVectors(targetOf(collection), [id]);
        return vector ? (vector.metadata ?? {}) : null;
      },

      async createObject(collection, object) {
        const target = targetOf(collection);
        const { _id, _vector, ...metadata } = object;
        if (!Array.isArray(_vector)) throw new Error('A vector is required');
        const id = _id ? String(_id) : crypto.randomUUID();
        // An upsert would silently replace an existing record that has this ID.
        if (_id && (await fetchVectors(target, [id])).length) throw new Error(`A record with ID ${id} already exists`);
        await data(target.host, 'POST', '/vectors/upsert', {
          vectors: [{ id, values: _vector, metadata }],
          namespace: target.namespace,
        });
      },

      async updateObject(collection, id, changes) {
        const empty = Object.keys(changes).find((key) => changes[key] === null);
        if (empty) throw new Error(`Pinecone cannot clear a field. Enter a value for ${empty}.`);
        const { host, namespace } = targetOf(collection);
        await data(host, 'POST', '/vectors/update', { id, setMetadata: changes, namespace });
      },

      async deleteObjects(collection, ids) {
        const { host, namespace } = targetOf(collection);
        await data(host, 'POST', '/vectors/delete', { ids, namespace });
      },

      async createCollection({ name, vectorSize, distance }) {
        await control('POST', '/indexes', {
          name,
          dimension: vectorSize,
          metric: distance ?? 'cosine',
          // The one region that every Pinecone plan offers.
          spec: { serverless: { cloud: 'aws', region: 'us-east-1' } },
        });
      },

      async deleteCollection(collection) {
        const { index, host, namespace, isEmpty } = targetOf(collection);
        if (isEmpty) await control('DELETE', `/indexes/${encodeURIComponent(index)}`);
        else await data(host, 'POST', '/vectors/delete', { deleteAll: true, namespace });
      },

      async search(collection, { query, limit }) {
        const { host, namespace } = targetOf(collection);
        const { matches = [] } = await data<{ matches?: Vector[] }>(host, 'POST', '/query', {
          ...parseVectorQuery(query),
          topK: limit,
          includeMetadata: true,
          namespace,
        });
        return matches.map(toRow);
      },
    };
  },
};
