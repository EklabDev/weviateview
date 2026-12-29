import { basicAuth, requestJson } from '../http';
import type { CollectionInfo, DatabaseClient, PropertyInfo, Provider, Row } from './types';
import { quoteIdentifier } from './util';

interface QueryResponse {
  data?: { fields: string[]; values: unknown[][] };
  errors?: { message: string }[];
}

const SAMPLE_SIZE = 200;
const DELETE_BATCH = 5000;

/** Maps a Cypher type name to a form field type. */
function toPropertyInfo(name: string, cypherTypes: string[]): PropertyInfo {
  const types = [...new Set(cypherTypes.map((t) => t.replace(/ NOT NULL/g, '')))];
  const scalar = (type: string): string | undefined =>
    ({ STRING: 'text', INTEGER: 'int', FLOAT: 'number', BOOLEAN: 'boolean' })[type];
  const type = types.length === 1 ? types[0] : undefined;
  if (type) {
    const item = type.match(/^LIST<(.+)>$/)?.[1];
    const mapped = item ? scalar(item) && `${scalar(item)}[]` : scalar(type);
    if (mapped) return { name, dataType: [mapped] };
  }
  // Dates, points and mixed types would be saved back as plain text, so they are not editable.
  return { name, dataType: [types.join(' | ').toLowerCase() || 'json'], readOnly: true };
}

export const neo4j: Provider = {
  info: {
    id: 'neo4j',
    label: 'Neo4j (5.19 or later)',
    category: 'Graph',
    defaultUrl: 'http://localhost:7474',
    fields: ['username', 'password', 'database'],
    sortable: true,
    searchModes: [
      { id: 'text', label: 'Contains text', placeholder: 'Enter text to find...', usesProperties: true },
    ],
    queryLanguages: [{ id: 'cypher', label: 'Cypher', example: 'MATCH (n)-[r]->(m) RETURN n, type(r), m LIMIT 25' }],
  },

  connect(connection): DatabaseClient {
    const headers = { Authorization: basicAuth(connection.username || 'neo4j', connection.password) };
    const url = `${connection.url}/db/${encodeURIComponent(connection.database || 'neo4j')}/query/v2`;

    const run = async (statement: string, parameters: Record<string, unknown> = {}) => {
      const response = await requestJson<QueryResponse>('POST', url, headers, { statement, parameters });
      if (response.errors?.length) throw new Error(response.errors.map((e) => e.message).join('; '));
      const { fields, values } = response.data ?? { fields: [], values: [] };
      return values.map((row) => Object.fromEntries(fields.map((field, i) => [field, row[i]])));
    };

    /** A MATCH clause that binds the collection's nodes or relationships to `x`. */
    const match = ({ kind, name }: CollectionInfo) =>
      kind === 'edge' ? `MATCH (a)-[x:${quoteIdentifier(name)}]->(b)` : `MATCH (x:${quoteIdentifier(name)})`;
    const result = ({ kind }: CollectionInfo) =>
      `elementId(x) AS id, properties(x) AS props${kind === 'edge' ? ', elementId(a) AS source, elementId(b) AS target' : ''}`;

    const toRow = (record: Record<string, unknown>): Row => ({
      ...(record.source ? { _from: record.source, _to: record.target } : {}),
      ...(record.props as Record<string, unknown>),
      _additional: { id: String(record.id) },
    });

    const describe = async (name: string, kind: 'node' | 'edge'): Promise<CollectionInfo> => {
      const base: CollectionInfo = { name, kind, key: `${kind}:${name}`, count: null, properties: [] };
      const [counts, props] = await Promise.all([
        run(`${match(base)} RETURN count(x) AS count`),
        run(
          `${match(base)} WITH x LIMIT ${SAMPLE_SIZE} UNWIND keys(x) AS key
           RETURN key, collect(DISTINCT valueType(x[key])) AS types ORDER BY key`,
        ),
      ]);
      const endpoints: PropertyInfo[] =
        kind === 'edge'
          ? ['_from', '_to'].map((n) => ({ name: n, dataType: ['node'], readOnly: true }))
          : [];
      return {
        ...base,
        count: counts[0]?.count as number,
        properties: [...endpoints, ...props.map((p) => toPropertyInfo(p.key as string, p.types as string[]))],
        openSchema: true,
        canCreate: kind === 'node',
      };
    };

    /** Casts numbers, since JSON cannot tell the float 2.0 from the integer 2. */
    const setClause = (collection: CollectionInfo, changes: Record<string, unknown>) =>
      Object.keys(changes)
        .map((name, i) => {
          const type = collection.properties.find((p) => p.name === name)?.dataType[0];
          const value = `$values[${i}]`;
          const cast =
            type === 'number' ? `toFloat(${value})` : type === 'number[]' ? `[v IN ${value} | toFloat(v)]` : value;
          return `x.${quoteIdentifier(name)} = ${cast}`;
        })
        .join(', ');

    return {
      async listCollections() {
        const [labels, types] = await Promise.all([
          run('CALL db.labels() YIELD label RETURN label ORDER BY label'),
          run('CALL db.relationshipTypes() YIELD relationshipType AS type RETURN type ORDER BY type'),
        ]);
        return Promise.all([
          ...labels.map((l) => describe(l.label as string, 'node')),
          ...types.map((t) => describe(t.type as string, 'edge')),
        ]);
      },

      async getPage(collection, { limit, cursor, sort }) {
        const offset = (cursor as number | undefined) ?? 0;
        const order = sort ? `x.${quoteIdentifier(sort.property)} ${sort.order.toUpperCase()}, ` : '';
        const records = await run(
          `${match(collection)} RETURN ${result(collection)} ORDER BY ${order}elementId(x) SKIP ${offset} LIMIT ${limit}`,
        );
        return { rows: records.map(toRow), next: records.length === limit ? offset + limit : null };
      },

      async getObject(collection, id) {
        const [record] = await run(`${match(collection)} WHERE elementId(x) = $id RETURN properties(x) AS props`, { id });
        return record ? (record.props as Record<string, unknown>) : null;
      },

      async createObject(collection, object) {
        const set = setClause(collection, object);
        await run(`CREATE (x:${quoteIdentifier(collection.name)}) ${set ? `SET ${set}` : ''}`, {
          values: Object.values(object),
        });
      },

      async updateObject(collection, id, changes) {
        if (!Object.keys(changes).length) return;
        await run(`${match(collection)} WHERE elementId(x) = $id SET ${setClause(collection, changes)}`, {
          id,
          values: Object.values(changes),
        });
      },

      async deleteObjects(collection, ids) {
        await run(
          `${match(collection)} WHERE elementId(x) IN $ids ${collection.kind === 'edge' ? 'DELETE' : 'DETACH DELETE'} x`,
          { ids },
        );
      },

      async deleteCollection(collection) {
        const remove = collection.kind === 'edge' ? 'DELETE' : 'DETACH DELETE';
        // In batches, because one huge transaction can exhaust the server's memory.
        for (;;) {
          const [{ deleted }] = await run(
            `${match(collection)} WITH x LIMIT ${DELETE_BATCH} ${remove} x RETURN count(*) AS deleted`,
          );
          if ((deleted as number) < DELETE_BATCH) return;
        }
      },

      async search(collection, { query, limit, properties }) {
        const records = await run(
          `${match(collection)}
           WHERE any(key IN coalesce($properties, keys(x))
             WHERE toLower(toStringOrNull(x[key])) CONTAINS toLower($query))
           RETURN ${result(collection)} LIMIT ${limit}`,
          { query, properties: properties ?? null },
        );
        return records.map(toRow);
      },

      runQuery: (_language, query) => run(query),

      async getNeighbors(id) {
        const records = await run(
          `MATCH (n)-[r]-(m) WHERE elementId(n) = $id
           RETURN type(r) AS edge, startNode(r) = n AS outgoing, elementId(m) AS id,
             labels(m) AS labels, properties(m) AS props LIMIT 100`,
          { id },
        );
        return records.map((r) => ({
          edge: r.edge as string,
          direction: r.outgoing ? 'out' : 'in',
          id: r.id as string,
          type: (r.labels as string[]).join(':'),
          properties: r.props as Record<string, unknown>,
        }));
      },
    };
  },
};
