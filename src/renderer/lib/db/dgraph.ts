import { requestJson } from '../http';
import type { CollectionInfo, DatabaseClient, Neighbor, PropertyInfo, Provider, Row } from './types';

type Node = Record<string, unknown>;

interface Predicate {
  predicate: string;
  type: string;
  list?: boolean;
  index?: boolean;
  tokenizer?: string[];
  reverse?: boolean;
}

interface Schema {
  schema?: Predicate[];
  types?: { name: string; fields?: { name: string }[] }[];
}

const TYPES: Record<string, string> = {
  string: 'text',
  default: 'text',
  int: 'int',
  float: 'number',
  bool: 'boolean',
  datetime: 'date',
  float32vector: 'json',
};

const NEW_TYPES: Record<string, string> = {
  text: 'string',
  int: 'int',
  number: 'float',
  boolean: 'bool',
  date: 'datetime',
};

const DELETE_BATCH = 1000;

const name = (predicate: string) => {
  if (/[<>"{}|^`\\\s]/.test(predicate)) throw new Error(`Dgraph does not allow the name "${predicate}"`);
  return `<${predicate}>`;
};

/** IDs go into the query itself, so only the exact format is accepted. */
const checkUid = (uid: unknown): string => {
  if (typeof uid !== 'string' || !/^0x[0-9a-f]+$/i.test(uid)) throw new Error(`Invalid uid: ${String(uid)}`);
  return uid;
};

const ownFields = ({ uid: _uid, 'dgraph.type': _type, ...fields }: Node) => fields;
const toRow = (node: Node): Row => ({ ...ownFields(node), _additional: { id: String(node.uid) } });

/** A filter that uses whichever text index the predicate has, or null if it has none. */
function textFilter({ predicate, tokenizer = [] }: Predicate, query: string): string | null {
  const text = JSON.stringify(query);
  if (tokenizer.includes('fulltext')) return `alloftext(${name(predicate)}, ${text})`;
  if (tokenizer.includes('term')) return `allofterms(${name(predicate)}, ${text})`;
  if (tokenizer.some((t) => t === 'exact' || t === 'hash')) return `eq(${name(predicate)}, ${text})`;
  return null;
}

export const dgraph: Provider = {
  info: {
    id: 'dgraph',
    label: 'Dgraph',
    category: 'Graph',
    defaultUrl: 'http://localhost:8080',
    fields: ['apiKey'],
    sortable: true,
    keepsDanglingLinks: true,
    searchModes: [
      { id: 'text', label: 'Words in indexed text', placeholder: 'Enter words to find...', usesProperties: true },
    ],
    queryLanguages: [
      { id: 'dql', label: 'DQL (read-only)', example: '{ q(func: type(MyType), first: 25) { uid expand(_all_) } }' },
    ],
    createCollection: {
      propertyTypes: ['text', 'int', 'number', 'boolean', 'date', 'text[]', 'int[]', 'number[]'],
    },
  },

  connect(connection): DatabaseClient {
    const headers: Record<string, string> = connection.apiKey ? { 'X-Dgraph-AuthToken': connection.apiKey } : {};
    // Dgraph reports most failures with status 200.
    const call = async <T>(path: string, body: unknown) => {
      const response = await requestJson<{ data?: T; errors?: { message: string }[] }>(
        'POST',
        `${connection.url}${path}`,
        headers,
        body,
      );
      if (response.errors?.length) throw new Error(response.errors.map((e) => e.message).join('; '));
      return response.data as T;
    };
    const query = <T = Record<string, Node[]>>(dql: string) => call<T>('/query', { query: dql });
    const mutate = (body: { set?: Node[]; delete?: Node[] }) => call('/mutate?commitNow=true', body);
    const alter = async (body: unknown) => {
      await call('/alter', body);
    };

    const loadSchema = async () => {
      const { schema = [], types = [] } = await query<Schema>('schema {}');
      return {
        predicates: new Map(schema.map((p) => [p.predicate, p])),
        types: types.filter((t) => !t.name.startsWith('dgraph.')),
      };
    };

    /** The type's own values, without relationships. */
    const selection = (collection: CollectionInfo) =>
      ['uid', ...collection.properties.map((p) => name(p.name))].join('\n');
    const ofType = (collection: CollectionInfo) => `type(${name(collection.name)})`;

    const deleteNodes = (uids: unknown[]) => mutate({ delete: uids.map((uid) => ({ uid: checkUid(uid) })) });

    return {
      async listCollections() {
        const { predicates, types } = await loadSchema();
        return Promise.all(
          types.map(async (type): Promise<CollectionInfo> => {
            const { q } = await query(`{ q(func: type(${name(type.name)})) { count(uid) } }`);
            const fields = (type.fields ?? []).flatMap((f) => predicates.get(f.name) ?? []);
            const properties = fields
              .filter((p) => p.type !== 'uid')
              .map((p): PropertyInfo => {
                const known = TYPES[p.type];
                return {
                  name: p.predicate,
                  dataType: [known ? `${known}${p.list ? '[]' : ''}` : p.type],
                  readOnly: !known || undefined,
                };
              });
            return {
              name: type.name,
              key: type.name,
              kind: 'node',
              count: q[0]?.count as number,
              properties,
              canCreate: true,
              linked: true,
            };
          }),
        );
      },

      async getPage(collection, { limit, cursor, sort }) {
        const offset = (cursor as number | undefined) ?? 0;
        const order = sort ? `, order${sort.order}: ${name(sort.property)}` : '';
        const { q } = await query(
          `{ q(func: ${ofType(collection)}, first: ${limit}, offset: ${offset}${order}) { ${selection(collection)} } }`,
        );
        return { rows: q.map(toRow), next: q.length === limit ? offset + limit : null };
      },

      async getObject(collection, id) {
        const { q } = await query(
          `{ q(func: uid(${checkUid(id)})) @filter(${ofType(collection)}) { ${selection(collection)} } }`,
        );
        return q[0] ? ownFields(q[0]) : null;
      },

      async createObject(collection, object) {
        await mutate({ set: [{ ...object, uid: '_:new', 'dgraph.type': collection.name }] });
      },

      async updateObject(_collection, id, changes) {
        const uid = checkUid(id);
        // Setting a list adds to it, so lists are cleared first, as are emptied fields.
        const cleared = Object.entries(changes).filter(([, value]) => value === null || Array.isArray(value));
        const set = Object.entries(changes).filter(([, value]) => value !== null);
        await mutate({
          ...(cleared.length ? { delete: [{ uid, ...Object.fromEntries(cleared.map(([key]) => [key, null])) }] } : {}),
          ...(set.length ? { set: [{ uid, ...Object.fromEntries(set) }] } : {}),
        });
      },

      async deleteObjects(_collection, ids) {
        await deleteNodes(ids);
      },

      async createCollection({ name: typeName, properties }) {
        // Fields belong to the whole database, so redefining one would change other types too.
        const { predicates, types } = await loadSchema();
        if (types.some((t) => t.name === typeName)) throw new Error(`The type ${typeName} already exists`);
        const lines: string[] = [];
        for (const p of properties) {
          const type = p.dataType[0];
          const list = type.endsWith('[]');
          const target = NEW_TYPES[type.replace('[]', '')];
          const existing = predicates.get(p.name);
          if (!existing) {
            const index = target === 'string' ? ' @index(term)' : '';
            lines.push(`${name(p.name)}: ${list ? `[${target}]` : target}${index} .`);
          } else if (existing.type !== target || Boolean(existing.list) !== list) {
            throw new Error(
              `The field ${p.name} already exists in this database with type ${existing.type}. Use another name, such as ${typeName}.${p.name}.`,
            );
          }
        }
        lines.push(`type ${name(typeName)} {`, ...properties.map((p) => name(p.name)), '}');
        await alter({ schema: lines.join('\n') });
      },

      async deleteCollection(collection) {
        for (;;) {
          const { q } = await query(`{ q(func: ${ofType(collection)}, first: ${DELETE_BATCH}) { uid } }`);
          if (!q.length) break;
          await deleteNodes(q.map((node) => node.uid));
        }
        await alter({ drop_op: 'TYPE', drop_value: collection.name });
      },

      async search(collection, { query: text, limit, properties }) {
        const { predicates } = await loadSchema();
        const filters = collection.properties
          .filter((p) => !properties || properties.includes(p.name))
          .map((p) => predicates.get(p.name))
          .filter((p): p is Predicate => p?.type === 'string' || p?.type === 'default')
          .map((p) => textFilter(p, text))
          .filter(Boolean);
        if (!filters.length) throw new Error('None of the selected fields has a term, fulltext, exact or hash index');
        const { q } = await query(
          `{ q(func: ${ofType(collection)}, first: ${limit}) @filter(${filters.join(' OR ')}) { ${selection(collection)} } }`,
        );
        return q.map(toRow);
      },

      async runQuery(_language, text) {
        const blocks = Object.entries(await query<Record<string, unknown>>(text));
        const [first] = blocks;
        return blocks.length === 1 && Array.isArray(first[1]) ? (first[1] as Node[]) : [Object.fromEntries(blocks)];
      },

      async getNeighbors(id) {
        const { predicates } = await loadSchema();
        const links = [...predicates.values()].filter((p) => p.type === 'uid' && !p.predicate.startsWith('dgraph.'));
        if (!links.length) return [];
        // Incoming links can only be followed where the schema declares @reverse.
        const directions = links.flatMap((p) => [
          { edge: p.predicate, direction: 'out' as const },
          ...(p.reverse ? [{ edge: p.predicate, direction: 'in' as const }] : []),
        ]);
        const { q } = await query<{ q: Node[] }>(
          `{ q(func: uid(${checkUid(id)})) { ${directions
            .map(
              ({ edge, direction }, i) =>
                `e${i}: ${direction === 'in' ? `<~${edge}>` : name(edge)} (first: 100) { uid dgraph.type expand(_all_) }`,
            )
            .join('\n')} } }`,
        );
        return directions
          .flatMap((link, i) => {
            const found = q[0]?.[`e${i}`];
            // A predicate that is not a list holds a single node.
            const nodes = (Array.isArray(found) ? found : found ? [found] : []) as Node[];
            return nodes.map(
              (node): Neighbor => ({
                ...link,
                id: String(node.uid),
                type: ((node['dgraph.type'] as string[] | undefined) ?? []).join(':'),
                properties: ownFields(node),
              }),
            );
          })
          .slice(0, 100);
      },
    };
  },
};
