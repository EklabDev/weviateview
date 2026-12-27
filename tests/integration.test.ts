// Needs the databases in docker-compose.test.yml, and the LanceDB bridge from
// src-tauri/examples. Run with `npm run test:integration`.
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { connect, providers } from '../src/renderer/lib/db';
import type { CollectionInfo, Connection, DatabaseClient, NewCollection } from '../src/renderer/lib/db';
import type { HttpRequest } from '../src/renderer/lib/http';

// Stands in for the Tauri shell: plain fetch for HTTP, and the app's own Rust code for LanceDB.
vi.mock('@tauri-apps/api/core', () => {
  let ask: ((request: unknown) => Promise<unknown>) | undefined;
  const startBridge = () => {
    const bridge = spawn(process.env.LANCE_BRIDGE ?? 'src-tauri/target/debug/examples/lance_bridge', {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const waiting: ((line: string) => void)[] = [];
    createInterface({ input: bridge.stdout }).on('line', (line) => waiting.shift()?.(line));
    return (request: unknown) =>
      new Promise((resolve, reject) => {
        waiting.push((line) => {
          const reply = JSON.parse(line);
          if ('error' in reply) reject(new Error(reply.error));
          else resolve(reply.ok);
        });
        bridge.stdin.write(`${JSON.stringify(request)}\n`);
      });
  };
  return {
    isTauri: () => true,
    invoke: async (command: string, { request }: { request: unknown }) => {
      if (command === 'lance_request') return (ask ??= startBridge())(request);
      const { url, ...options } = request as HttpRequest;
      const response = await fetch(url, options);
      return { status: response.status, body: await response.text() };
    },
  };
});

const base = { id: 't', name: 't' };
const connections: Record<string, Connection> = {
  weaviate: { ...base, provider: 'weaviate', url: 'http://127.0.0.1:18080' },
  qdrant: { ...base, provider: 'qdrant', url: 'http://127.0.0.1:18081', apiKey: 'test-key' },
  chroma: { ...base, provider: 'chroma', url: 'http://127.0.0.1:18082' },
  neo4j: { ...base, provider: 'neo4j', url: 'http://127.0.0.1:18083', password: 'test-password' },
  arcadedb: {
    ...base,
    provider: 'arcadedb',
    url: 'http://127.0.0.1:18084',
    password: 'test-password',
    database: 'test',
  },
  pinecone: { ...base, provider: 'pinecone', url: 'http://localhost:5080', apiKey: 'any' },
  typesense: { ...base, provider: 'typesense', url: 'http://127.0.0.1:18085', apiKey: 'test-key' },
  opensearch: { ...base, provider: 'opensearch', url: 'http://127.0.0.1:18086' },
  arangodb: { ...base, provider: 'arangodb', url: 'http://127.0.0.1:18087', password: 'test-password' },
  dgraph: { ...base, provider: 'dgraph', url: 'http://127.0.0.1:18088' },
  lancedb: { ...base, provider: 'lancedb', url: mkdtempSync(join(tmpdir(), 'lancedb-test-')) },
};

const VECTOR_FIELDS: Record<string, string> = {
  qdrant: '_vector',
  chroma: '_vector',
  pinecone: '_vector',
  typesense: 'vector',
  opensearch: 'vector',
  lancedb: 'vector',
};
const ID_FIELDS: Record<string, string> = {
  qdrant: '_id',
  chroma: '_id',
  pinecone: '_id',
  opensearch: '_id',
  typesense: 'id',
  arangodb: '_key',
};
const GRAPHS = ['neo4j', 'arcadedb', 'arangodb', 'dgraph'];

const TRICKY = 'He said "hi" \\ it\'s `ok` {x}';

const definition = {
  kind: 'node',
  vectorSize: 3,
  properties: [
    { name: 'title', dataType: ['text'] },
    { name: 'pages', dataType: ['int'] },
    { name: 'rating', dataType: ['number'] },
    { name: 'tags', dataType: ['text[]'] },
  ],
} satisfies Omit<NewCollection, 'name'>;

async function findIn(client: DatabaseClient, name: string): Promise<CollectionInfo> {
  const found = (await client.listCollections()).find((c) => c.name === name);
  if (!found) throw new Error(`${name} not listed`);
  return found;
}

describe.each(Object.keys(connections))('%s', (id) => {
  const client = connect(connections[id]);
  const { info } = providers[connections[id].provider];
  const vectorField = VECTOR_FIELDS[id];
  const hasVectors = Boolean(vectorField);
  const hasText = id !== 'pinecone';
  // Chroma keeps metadata lists in newer versions only.
  const hasTags = id !== 'chroma';
  // Some databases only allow lowercase names.
  const NAME = id === 'opensearch' || id === 'pinecone' ? 'book' : 'Book';
  const find = (_client: DatabaseClient, name = NAME) => findIn(client, name);
  // Chroma keeps the main text in a field of its own.
  const text = id === 'chroma' ? 'document' : 'title';
  const book = (title: string, pages: number, vector: number[]) => ({
    [text]: title,
    pages,
    rating: 2.5,
    ...(hasTags ? { tags: ['a', 'b'] } : {}),
    ...(hasVectors ? { [vectorField]: vector } : {}),
  });

  beforeAll(async () => {
    // Twice, because Pinecone empties an index first and deletes it second.
    for (let round = 0; round < 2; round++) {
      for (const c of await client.listCollections()) await client.deleteCollection(c);
    }
    // Its emulator cleans up a deleted index late, taking the data of a new one on the same port with it.
    if (id === 'pinecone') await new Promise((resolve) => setTimeout(resolve, 5000));
    if (client.createCollection) {
      const allowed = info.createCollection?.propertyTypes;
      const properties = definition.properties.filter((p) => allowed?.includes(p.dataType[0]));
      await client.createCollection({ ...definition, name: NAME, properties });
    }
    const target = client.createCollection
      ? await find(client)
      : { name: NAME, key: NAME, kind: 'node' as const, count: 0, properties: definition.properties };
    await client.createObject(target, book('Alpha dune', 100, [1, 0, 0]));
    await client.createObject(target, book(TRICKY, 200, [0, 1, 0]));
    await client.createObject(target, book('Gamma', 300, [0, 0, 1]));
  }, 60_000);

  it('lists the collection with count and types', async () => {
    const c = await find(client);
    expect(c.count).toBe(3);
    if (hasTags) expect(c.properties.find((p) => p.name === 'tags')?.dataType).toEqual(['text[]']);
    const types = Object.fromEntries(c.properties.map((p) => [p.name, p.dataType[0]]));
    expect(types).toMatchObject({ [text]: 'text', pages: 'int', rating: 'number' });
  });

  it('pages through every object once', async () => {
    const c = await find(client);
    const first = await client.getPage(c, { limit: 2 });
    expect(first.rows).toHaveLength(2);
    expect(first.next).not.toBeNull();
    const second = await client.getPage(c, { limit: 2, cursor: first.next });
    expect(second.rows).toHaveLength(1);
    expect(second.next).toBeNull();
    const titles = [...first.rows, ...second.rows].map((r) => r[text]);
    expect(new Set(titles)).toEqual(new Set(['Alpha dune', TRICKY, 'Gamma']));
  });

  it('updates only the changed field', async () => {
    const c = await find(client);
    const row = (await client.getPage(c, { limit: 10 })).rows.find((r) => r[text] === 'Gamma')!;
    await client.updateObject(c, row._additional.id, { rating: 4, [text]: 'Gamma "2"' });
    // LanceDB gives an edited row a new ID, so look it up again.
    const { rows } = await client.getPage(c, { limit: 10 });
    const after = await client.getObject(c, rows.find((r) => r.pages === 300)!._additional.id);
    expect(rows).toHaveLength(3);
    expect(after).toMatchObject({ [text]: 'Gamma "2"', pages: 300, rating: 4 });
    const updated = await find(client);
    expect(updated.properties.find((p) => p.name === 'rating')?.dataType).toEqual(['number']);
  });

  it.runIf(hasTags && id !== 'lancedb')('replaces a list instead of adding to it', async () => {
    const c = await find(client);
    const row = (await client.getPage(c, { limit: 10 })).rows.find((r) => r[text] === 'Alpha dune')!;
    await client.updateObject(c, row._additional.id, { tags: ['c'] });
    expect((await client.getObject(c, row._additional.id))?.tags).toEqual(['c']);
  });

  it.runIf(['qdrant', 'opensearch', 'typesense', 'arcadedb', 'arangodb'].includes(id))(
    'replaces a nested object instead of merging it',
    async () => {
      const c = await find(client);
      const id = (await client.getPage(c, { limit: 1 })).rows[0]._additional.id;
      await client.updateObject(c, id, { extra: { a: 1, b: 2 } });
      await client.updateObject(c, id, { extra: { a: 3 } });
      expect((await client.getObject(c, id))?.extra).toEqual({ a: 3 });
    },
  );

  it.runIf(info.sortable)('sorts', async () => {
    const c = await find(client);
    const { rows } = await client.getPage(c, { limit: 3, sort: { property: 'pages', order: 'desc' } });
    expect(rows.map((r) => r.pages)).toEqual([300, 200, 100]);
    const byText = await client.getPage(c, { limit: 1, sort: { property: text, order: 'asc' } });
    if (c.properties.find((p) => p.name === text)?.sortable !== false) {
      expect(byText.rows[0][text]).toBe('Alpha dune');
    }
  });

  it.runIf(hasText)('finds text, including quotes', async () => {
    const c = await find(client);
    const mode = id === 'weaviate' ? 'bm25' : 'text';
    const properties = id === 'chroma' ? undefined : ['title'];
    const plain = await client.search(c, { mode, query: 'dune', limit: 5, properties });
    expect(plain.map((r) => r[text])).toEqual(['Alpha dune']);
    const quoted = await client.search(c, { mode, query: 'said "hi"', limit: 5, properties });
    expect(quoted[0]?.[text]).toBe(TRICKY);
  });

  it.runIf(hasVectors)('finds the nearest by vector and by ID', async () => {
    const c = await find(client);
    const byVector = await client.search(c, { mode: 'near', query: '[0.9, 0.1, 0]', limit: 1 });
    expect(byVector[0][text]).toBe('Alpha dune');
    const byId = await client.search(c, { mode: 'near', query: byVector[0]._additional.id, limit: 3 });
    expect(byId.length).toBeGreaterThan(0);
  });

  it.runIf(id in ID_FIELDS)('refuses to overwrite an existing ID', async () => {
    const c = await find(client);
    const existing = (await client.getPage(c, { limit: 1 })).rows[0]._additional.id.split('/').pop();
    const object = { ...book('x', 1, [1, 1, 1]), [ID_FIELDS[id]]: existing };
    await expect(client.createObject(c, object)).rejects.toThrow(/exist|conflict|unique/i);
    expect((await find(client)).count).toBe(3);
  });

  it.runIf(GRAPHS.includes(id))('shows relationships', async () => {
    const c = await find(client);
    const { rows } = await client.getPage(c, { limit: 3, sort: { property: 'pages', order: 'asc' } });
    const [from, to] = rows.map((r) => r._additional.id);
    if (id === 'neo4j') {
      await client.runQuery!(
        'cypher',
        "MATCH (a:Book {pages: 100}), (b:Book {pages: 200}) CREATE (a)-[:CITES {on: date('2026-01-02')}]->(b)",
      );
    } else if (id === 'arcadedb') {
      await client.runQuery!('sql', 'CREATE EDGE TYPE CITES');
      await client.runQuery!('sql', `CREATE EDGE CITES FROM ${from} TO ${to}`);
    } else if (id === 'arangodb') {
      await client.createCollection!({ name: 'CITES', kind: 'edge', properties: [] });
      await client.createObject(await find(client, 'CITES'), { _from: from, _to: to });
    } else {
      const post = (path: string, body: string) =>
        fetch(`${connections.dgraph.url}${path}`, {
          method: 'POST',
          body,
          headers: { 'Content-Type': 'application/json' },
        }).then(async (r) => expect((await r.json()).errors).toBeUndefined());
      await post('/alter', JSON.stringify({ schema: 'CITES: [uid] @reverse .' }));
      await post('/mutate?commitNow=true', JSON.stringify({ set: [{ uid: from, CITES: [{ uid: to }] }] }));
    }

    expect(await client.getNeighbors!(from)).toMatchObject([
      { edge: 'CITES', direction: 'out', type: 'Book', id: to, properties: { pages: 200 } },
    ]);
    expect(await client.getNeighbors!(to)).toMatchObject([{ edge: 'CITES', direction: 'in', id: from }]);

    if (id !== 'dgraph') {
      const edges = await find(client, 'CITES');
      expect(edges).toMatchObject({ kind: 'edge', count: 1 });
      const [edge] = (await client.getPage(edges, { limit: 5 })).rows;
      expect(edge).toMatchObject({ _from: from, _to: to });
      if (id === 'neo4j') expect(edges.properties.find((p) => p.name === 'on')?.readOnly).toBe(true);
    }
  });

  it.runIf(id === 'dgraph')('refuses to redefine a field that another type uses', async () => {
    const properties = [{ name: 'pages', dataType: ['text'] }];
    await expect(client.createCollection!({ name: 'Other', properties })).rejects.toThrow(/already exists/);
  });

  it.runIf(['arangodb', 'opensearch', 'dgraph'].includes(id))('runs a query', async () => {
    const queries: Record<string, string> = {
      arangodb: 'FOR b IN Book FILTER b.pages == 100 RETURN b',
      opensearch: 'SELECT * FROM book WHERE pages = 100',
      dgraph: '{ q(func: type(Book)) @filter(allofterms(title, "dune")) { title pages } }',
    };
    expect(await client.runQuery!('', queries[id])).toMatchObject([{ pages: 100 }]);
  });

  it.runIf(id === 'lancedb')('stores images, dates and vectors, and rejects bad input', async () => {
    const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255]).toString('base64');
    await client.createCollection!({
      name: 'Media',
      vectorSize: 2,
      properties: [
        { name: 'caption', dataType: ['text'] },
        { name: 'image', dataType: ['blob'] },
        { name: 'taken', dataType: ['date'] },
      ],
    });
    const c = await find(client, 'Media');
    await client.createObject(c, { caption: "it's", image, taken: '2026-01-02T03:04:00.000Z', vector: [1, 0] });
    const large = Buffer.alloc(2 * 1024 * 1024).toString('base64');
    await client.createObject(c, { caption: 'large', image: large, vector: [0, 1] });
    const { rows } = await client.getPage(c, { limit: 5 });
    expect(rows[0]).toMatchObject({ caption: "it's", image });
    expect(new Date(String(rows[0].taken)).toISOString()).toBe('2026-01-02T03:04:00.000Z');
    expect(rows[1].image).toBe(`size:${2 * 1024 * 1024}`);

    // Editing must leave the columns that the form cannot show as they were.
    await client.updateObject(c, rows[0]._additional.id, { caption: 'new' });
    const [found] = await client.search(c, { mode: 'near', query: '[1, 0]', limit: 1 });
    expect(found).toMatchObject({ caption: 'new', image });

    await expect(client.updateObject(c, '999999', { caption: 'x' })).rejects.toThrow(/Refresh/);
    await expect(client.createObject(c, { nope: 1 })).rejects.toThrow(/no column named nope/);
    await expect(client.createObject(c, { vector: [1, 2, 3] })).rejects.toThrow();
    const missing = connect({ ...connections.lancedb, url: '/no/such/folder' });
    await expect(missing.listCollections()).rejects.toThrow(/no folder/);
    await client.deleteCollection(c);
  });

  it.runIf(id === 'arcadedb')('refuses to drop a type that others extend', async () => {
    await client.runQuery!('sql', 'CREATE VERTEX TYPE Novel EXTENDS Book');
    await expect(client.deleteCollection(await find(client))).rejects.toThrow(/Novel/);
    expect((await find(client)).count).toBe(3);
    await client.deleteCollection(await find(client, 'Novel'));
  });

  it.runIf(id === 'weaviate')('reads structured types, blobs and runs GraphQL', async () => {
    await client.createCollection!({
      name: 'Place',
      properties: [
        { name: 'at', dataType: ['geoCoordinates'] },
        { name: 'seen', dataType: ['date'] },
        { name: 'photo', dataType: ['blob'] },
      ],
    });
    const c = await find(client, 'Place');
    const object = { at: { latitude: 1.5, longitude: 2.5 }, seen: '2026-01-02T03:04:00Z', photo: 'aGk=' };
    await client.createObject(c, object);
    const [row] = (await client.getPage(c, { limit: 5 })).rows;
    expect(row).toMatchObject(object);
    expect(await client.runQuery!('graphql', '{ Get { Place { photo } } }')).toEqual([{ photo: 'aGk=' }]);
    await expect(client.runQuery!('graphql', '{ Get { Nope } }')).rejects.toThrow(/Nope/);
    await client.deleteCollection(c);
  });

  it('reports a readable error', async () => {
    const c = await find(client);
    const key = id === 'pinecone' ? JSON.stringify({ host: 'http://localhost:5080/x' }) : '00000000-0000-0000-0000-000000000000';
    const missing = { ...c, name: 'Missing', key };
    if (id === 'neo4j') {
      await expect(client.runQuery!('cypher', 'NOT CYPHER')).rejects.toThrow(/Invalid input/);
    } else if (id === 'dgraph') {
      // An unknown type is simply empty here.
      await expect(client.runQuery!('dql', '{ nope')).rejects.toThrow(/\w{4,}/);
    } else {
      await expect(client.getPage(missing, { limit: 1 })).rejects.toThrow(/\w{4,}/);
    }
  });

  it('deletes objects, then the collection', async () => {
    const c = await find(client);
    const { rows } = await client.getPage(c, { limit: 10 });
    await client.deleteObjects(c, [rows[0]._additional.id]);
    expect((await find(client)).count).toBe(2);
    await client.deleteCollection(await find(client));
    const left = (await client.listCollections()).find((x) => x.name === NAME);
    // Neo4j keeps a used label's name until restart, but with nothing in it.
    expect(left?.count ?? 0).toBe(0);
  });
});
