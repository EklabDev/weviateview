import { basicAuth, requestJson } from '../http';
import type { CollectionInfo, CollectionKind, DatabaseClient, Neighbor, PropertyInfo, Provider, Row } from './types';
import { inferProperties, quoteIdentifier } from './util';

type ArcadeRecord = Record<string, unknown>;

interface SchemaType {
  name: string;
  type: string;
  parentTypes?: string[];
  properties?: { name: string; type: string }[];
}

const KINDS: Record<string, CollectionKind> = { vertex: 'node', edge: 'edge', document: 'document' };

const TYPES: Record<string, string> = {
  STRING: 'text',
  BOOLEAN: 'boolean',
  BYTE: 'int',
  SHORT: 'int',
  INTEGER: 'int',
  LONG: 'int',
  FLOAT: 'number',
  DOUBLE: 'number',
  DECIMAL: 'number',
  LIST: 'json',
  MAP: 'json',
  EMBEDDED: 'json',
  ARRAY_OF_FLOATS: 'number[]',
  ARRAY_OF_DOUBLES: 'number[]',
  ARRAY_OF_INTEGERS: 'int[]',
};

const NEW_PROPERTY_TYPES: Record<string, string> = {
  text: 'STRING',
  int: 'LONG',
  number: 'DOUBLE',
  boolean: 'BOOLEAN',
  date: 'DATETIME',
};

/** Record IDs go into the statement itself, so only the exact format is accepted. */
function checkRid(rid: unknown): string {
  if (typeof rid !== 'string' || !/^#\d+:\d+$/.test(rid)) throw new Error(`Invalid record ID: ${String(rid)}`);
  return rid;
}

/** Drops ArcadeDB's own fields, such as @rid and @type. */
const ownFields = (record: ArcadeRecord) =>
  Object.fromEntries(Object.entries(record).filter(([key]) => !key.startsWith('@')));

const toRow = (record: ArcadeRecord): Row => ({
  ...(record['@out'] ? { _from: record['@out'], _to: record['@in'] } : {}),
  ...ownFields(record),
  _additional: { id: String(record['@rid']) },
});

export const arcadedb: Provider = {
  info: {
    id: 'arcadedb',
    label: 'ArcadeDB',
    category: 'Multi-model',
    defaultUrl: 'http://localhost:2480',
    fields: ['username', 'password', 'database'],
    required: ['database'],
    sortable: true,
    searchModes: [
      { id: 'text', label: 'Contains text', placeholder: 'Enter text to find...', usesProperties: true },
    ],
    queryLanguages: [
      { id: 'sql', label: 'SQL', example: 'SELECT FROM MyType LIMIT 25' },
      { id: 'cypher', label: 'Cypher', example: 'MATCH (n)-[r]->(m) RETURN n, r, m LIMIT 25' },
      { id: 'gremlin', label: 'Gremlin', example: 'g.V().limit(25)' },
    ],
    createCollection: {
      propertyTypes: ['text', 'int', 'number', 'boolean', 'date', 'text[]', 'int[]', 'number[]'],
      kinds: ['node', 'edge', 'document'],
    },
  },

  connect(connection): DatabaseClient {
    const headers = { Authorization: basicAuth(connection.username || 'root', connection.password) };
    const database = encodeURIComponent(connection.database ?? '');

    const send = async (endpoint: 'query' | 'command', language: string, command: string, params?: ArcadeRecord) =>
      (
        await requestJson<{ result: ArcadeRecord[] }>('POST', `${connection.url}/api/v1/${endpoint}/${database}`, headers, {
          language,
          command,
          ...(params ? { params } : {}),
        })
      ).result;
    const query = (sql: string, params?: ArcadeRecord) => send('query', 'sql', sql, params);
    const command = (sql: string, params?: ArcadeRecord) => send('command', 'sql', sql, params);

    const setClause = (fields: ArcadeRecord) =>
      Object.keys(fields)
        .map((name, i) => `${quoteIdentifier(name)} = :p${i}`)
        .join(', ');
    const setParams = (fields: ArcadeRecord) =>
      Object.fromEntries(Object.values(fields).map((value, i) => [`p${i}`, value]));

    return {
      async listCollections() {
        const types = (await query('SELECT FROM schema:types')) as unknown as SchemaType[];
        return Promise.all(
          types.map(async (type): Promise<CollectionInfo> => {
            const from = quoteIdentifier(type.name);
            const [counts, sample] = await Promise.all([
              query(`SELECT count(*) AS count FROM ${from}`),
              query(`SELECT FROM ${from} LIMIT 50`),
            ]);
            const kind = KINDS[type.type] ?? 'document';
            const inferred = inferProperties(sample.map(ownFields));
            const declared: PropertyInfo[] = (type.properties ?? []).map((p) => ({
              name: p.name,
              // The schema does not say what a list holds, but the records do.
              dataType: (p.type === 'LIST' && inferred.find((i) => i.name === p.name)?.dataType) || [
                TYPES[p.type] ?? p.type.toLowerCase(),
              ],
              // Other types, such as dates and links, do not survive a round trip as text.
              readOnly: !TYPES[p.type] || undefined,
            }));
            const names = new Set(declared.map((p) => p.name));
            const endpoints: PropertyInfo[] =
              kind === 'edge' ? ['_from', '_to'].map((n) => ({ name: n, dataType: ['link'], readOnly: true })) : [];
            return {
              name: type.name,
              key: type.name,
              kind,
              count: (counts[0]?.count as number | undefined) ?? null,
              properties: [
                ...endpoints,
                ...declared,
                ...inferred.filter((p) => !names.has(p.name)),
              ],
              openSchema: true,
              canCreate: kind !== 'edge',
            };
          }),
        );
      },

      async getPage(collection, { limit, cursor, sort }) {
        const offset = (cursor as number | undefined) ?? 0;
        const order = sort ? `ORDER BY ${quoteIdentifier(sort.property)} ${sort.order.toUpperCase()}` : '';
        const records = await query(
          `SELECT FROM ${quoteIdentifier(collection.name)} ${order} SKIP ${offset} LIMIT ${limit}`,
        );
        return { rows: records.map(toRow), next: records.length === limit ? offset + limit : null };
      },

      async getObject(_collection, id) {
        const [record] = await query(`SELECT FROM ${checkRid(id)}`);
        return record ? ownFields(record) : null;
      },

      async createObject(collection, object) {
        const set = setClause(object);
        const verb = collection.kind === 'node' ? 'CREATE VERTEX' : 'INSERT INTO';
        await command(`${verb} ${quoteIdentifier(collection.name)} ${set ? `SET ${set}` : 'CONTENT {}'}`, setParams(object));
      },

      async updateObject(_collection, id, changes) {
        if (!Object.keys(changes).length) return;
        await command(`UPDATE ${checkRid(id)} SET ${setClause(changes)}`, setParams(changes));
      },

      async deleteObjects(_collection, ids) {
        for (const id of ids) await command(`DELETE FROM ${checkRid(id)}`);
      },

      async createCollection({ name, kind, properties }) {
        const keyword = { node: 'VERTEX', edge: 'EDGE', document: 'DOCUMENT', collection: 'DOCUMENT' }[kind ?? 'node'];
        await command(`CREATE ${keyword} TYPE ${quoteIdentifier(name)}`);
        for (const p of properties) {
          const type = p.dataType[0].endsWith('[]') ? 'LIST' : (NEW_PROPERTY_TYPES[p.dataType[0]] ?? 'STRING');
          await command(`CREATE PROPERTY ${quoteIdentifier(name)}.${quoteIdentifier(p.name)} ${type}`);
        }
      },

      async deleteCollection(collection) {
        const name = quoteIdentifier(collection.name);
        // Deleting from a type also deletes the records of its subtypes, so refuse.
        const types = (await query('SELECT FROM schema:types')) as unknown as SchemaType[];
        const subtypes = types.filter((t) => t.parentTypes?.includes(collection.name)).map((t) => t.name);
        if (subtypes.length) {
          throw new Error(`Delete the types that extend ${collection.name} first: ${subtypes.join(', ')}`);
        }
        // Deleting vertices first also removes their edges, which dropping the type would leave dangling.
        if (collection.kind !== 'document') await command(`DELETE FROM ${name}`);
        await command(`DROP TYPE ${name} UNSAFE`);
      },

      async search(collection, { query: text, limit, properties }) {
        const fields = collection.properties.filter(
          (p) => p.dataType[0] === 'text' && (!properties || properties.includes(p.name)),
        );
        if (!fields.length) throw new Error('None of the selected fields contain text');
        const where = fields.map((p) => `${quoteIdentifier(p.name)}.toLowerCase() LIKE :text`).join(' OR ');
        const records = await query(
          `SELECT FROM ${quoteIdentifier(collection.name)} WHERE ${where} LIMIT ${limit}`,
          { text: `%${text.toLowerCase()}%` },
        );
        return records.map(toRow);
      },

      runQuery: (language, text) => send('command', language, text),

      async getNeighbors(id) {
        const rid = checkRid(id);
        const edges = await query(`SELECT expand(bothE()) FROM ${rid} LIMIT 100`);
        const other = (edge: ArcadeRecord) => checkRid(edge['@out'] === rid ? edge['@in'] : edge['@out']);
        const ids = [...new Set(edges.map(other))];
        const records = ids.length ? await query(`SELECT FROM [${ids.join(', ')}]`) : [];
        const byId = new Map(records.map((r) => [r['@rid'], r]));
        return edges.map((edge): Neighbor => {
          const record = byId.get(other(edge)) ?? {};
          return {
            edge: String(edge['@type']),
            direction: edge['@out'] === rid ? 'out' : 'in',
            id: other(edge),
            type: String(record['@type'] ?? ''),
            properties: ownFields(record),
          };
        });
      },
    };
  },
};
