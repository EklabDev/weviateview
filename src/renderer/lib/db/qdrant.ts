import { requestJson } from '../http';
import type { CollectionInfo, DatabaseClient, PropertyInfo, Provider, Row } from './types';
import { inferProperties, parseVectorQuery } from './util';

type PointId = string | number;

interface Point {
  id: PointId;
  payload?: Record<string, unknown> | null;
  score?: number;
}

interface VectorParams {
  size: number;
  distance: string;
}

interface CollectionDetails {
  points_count?: number | null;
  config: { params: { vectors?: VectorParams | Record<string, VectorParams> } };
}

/** Qdrant IDs are unsigned integers or UUIDs, and the two are not interchangeable. */
const toPointId = (id: string): PointId => (/^\d+$/.test(id) ? Number(id) : id);

const toRow = (point: Point): Row => ({
  ...(point.payload ?? {}),
  _additional: { id: String(point.id), ...(point.score === undefined ? {} : { score: point.score }) },
});

/** Returns [vector name, params]; the default vector has an empty name. */
function denseVectors(details: CollectionDetails): [string, VectorParams][] {
  const vectors = details.config.params.vectors;
  if (!vectors) return [];
  if (typeof (vectors as VectorParams).size === 'number') return [['', vectors as VectorParams]];
  return Object.entries(vectors as Record<string, VectorParams>);
}

const vectorField = (name: string) => (name ? `_vector:${name}` : '_vector');

export const qdrant: Provider = {
  info: {
    id: 'qdrant',
    label: 'Qdrant',
    category: 'Vector',
    defaultUrl: 'http://localhost:6333',
    fields: ['apiKey'],
    // Sorting would need a payload index on the field, so it is not offered.
    sortable: false,
    searchModes: [
      { id: 'near', label: 'Nearest to a vector or point ID', placeholder: '[0.1, 0.2, ...] or a point ID' },
      { id: 'text', label: 'Text match in payload', placeholder: 'Enter text to find...', usesProperties: true },
    ],
    queryLanguages: [],
    createCollection: { vector: { size: 'required', distances: ['Cosine', 'Dot', 'Euclid', 'Manhattan'] } },
  },

  connect(connection): DatabaseClient {
    const headers: Record<string, string> = connection.apiKey ? { 'api-key': connection.apiKey } : {};
    const call = async <T>(method: string, path: string, body?: unknown) =>
      (await requestJson<{ result: T }>(method, `${connection.url}/collections${path}`, headers, body)).result;
    const at = (name: string) => `/${encodeURIComponent(name)}`;

    const scroll = (name: string, body: Record<string, unknown>) =>
      call<{ points: Point[]; next_page_offset?: PointId | null }>('POST', `${at(name)}/points/scroll`, {
        with_payload: true,
        with_vector: false,
        ...body,
      });

    return {
      async listCollections() {
        const { collections } = await call<{ collections: { name: string }[] }>('GET', '');
        return Promise.all(
          collections.map(async ({ name }): Promise<CollectionInfo> => {
            const [details, sample] = await Promise.all([
              call<CollectionDetails>('GET', at(name)),
              scroll(name, { limit: 50 }),
            ]);
            const vectors = denseVectors(details);
            const createFields: PropertyInfo[] = [
              { name: '_id', dataType: ['text'], description: 'whole number or UUID; blank generates one' },
              ...vectors.map(([vector, params]) => ({
                name: vectorField(vector),
                dataType: ['json'],
                description: `array of ${params.size} numbers`,
              })),
            ];
            return {
              name,
              key: name,
              kind: 'collection',
              description: vectors
                .map(([vector, p]) => `${vector ? `${vector}: ` : ''}${p.size} dimensions, ${p.distance}`)
                .join('; '),
              count: details.points_count ?? null,
              properties: inferProperties(sample.points.map((p) => p.payload ?? {})),
              createFields,
              openSchema: true,
              canCreate: true,
            };
          }),
        );
      },

      async getPage(collection, { limit, cursor }) {
        const page = await scroll(collection.name, { limit, offset: cursor ?? null });
        return { rows: page.points.map(toRow), next: page.next_page_offset ?? null };
      },

      async getObject(collection, id) {
        const points = await call<Point[]>('POST', `${at(collection.name)}/points`, {
          ids: [toPointId(id)],
          with_payload: true,
        });
        return points[0] ? (points[0].payload ?? {}) : null;
      },

      async createObject(collection, object) {
        const { _id, ...fields } = object;
        const named: Record<string, unknown> = {};
        let vector: unknown = named;
        const payload: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(fields)) {
          if (key === '_vector') vector = value;
          else if (key.startsWith('_vector:')) named[key.slice('_vector:'.length)] = value;
          else payload[key] = value;
        }
        const id = _id ? toPointId(String(_id)) : crypto.randomUUID();
        // An upsert would silently replace an existing point that has this ID.
        if (_id && (await this.getObject(collection, String(id)))) {
          throw new Error(`A point with ID ${id} already exists`);
        }
        await call('PUT', `${at(collection.name)}/points?wait=true`, { points: [{ id, vector, payload }] });
      },

      async updateObject(collection, id, changes) {
        await call('POST', `${at(collection.name)}/points/payload?wait=true`, {
          payload: changes,
          points: [toPointId(id)],
        });
      },

      async deleteObjects(collection, ids) {
        await call('POST', `${at(collection.name)}/points/delete?wait=true`, { points: ids.map(toPointId) });
      },

      async createCollection({ name, vectorSize, distance }) {
        await call('PUT', at(name), { vectors: { size: vectorSize, distance: distance ?? 'Cosine' } });
      },

      async deleteCollection(collection) {
        await call('DELETE', at(collection.name));
      },

      async search(collection, { mode, query, limit, properties }) {
        if (mode === 'text') {
          const textFields = collection.properties
            .filter((p) => /^text/.test(p.dataType[0]) && (!properties || properties.includes(p.name)))
            .map((p) => p.name);
          if (!textFields.length) throw new Error('None of the selected fields contain text');
          const page = await scroll(collection.name, {
            limit,
            filter: { should: textFields.map((key) => ({ key, match: { text: query } })) },
          });
          return page.points.map(toRow);
        }
        const target = parseVectorQuery(query);
        const vectors = denseVectors(await call<CollectionDetails>('GET', at(collection.name)));
        const using = vectors[0]?.[0] || undefined;
        const { points } = await call<{ points: Point[] }>('POST', `${at(collection.name)}/points/query`, {
          query: 'id' in target ? toPointId(target.id) : target.vector,
          using,
          limit,
          with_payload: true,
        });
        return points.map(toRow);
      },
    };
  },
};
