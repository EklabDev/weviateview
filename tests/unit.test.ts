import { describe, expect, it } from 'vitest';
import { inferProperties, parseVectorQuery, quoteIdentifier } from '../src/renderer/lib/db/util';
import { normalizeUrl, parseSettings } from '../src/renderer/lib/settings';

describe('settings', () => {
  it('upgrades the original single-connection format', () => {
    const settings = parseSettings({ weaviateUrl: 'localhost:8080/', apiKey: 'k' });
    expect(settings.connections).toEqual([
      { id: 'legacy-weaviate', name: 'Weaviate', provider: 'weaviate', url: 'http://localhost:8080', apiKey: 'k' },
    ]);
    expect(settings.activeId).toBe('legacy-weaviate');
  });

  it('starts empty and prefers the new format', () => {
    expect(parseSettings(null)).toEqual({ connections: [], activeId: null });
    expect(parseSettings({ weaviateUrl: 'x', connections: [], activeId: null }).connections).toEqual([]);
  });

  it('normalizes URLs', () => {
    expect(normalizeUrl(' db.example.com// ')).toBe('http://db.example.com');
    expect(normalizeUrl('https://db.example.com')).toBe('https://db.example.com');
  });
});

describe('util', () => {
  it('infers types, falling back to json when they are mixed', () => {
    const types = Object.fromEntries(
      inferProperties([
        { a: 1, b: 'x', c: [1, 2.5], d: 1, e: null },
        { a: 1.5, b: 'y', c: [1], d: 'x' },
      ]).map((p) => [p.name, p.dataType[0]]),
    );
    expect(types).toEqual({ a: 'number', b: 'text', c: 'json', d: 'json' });
  });

  it('tells vectors from IDs', () => {
    expect(parseVectorQuery('[1, 2]')).toEqual({ vector: [1, 2] });
    expect(parseVectorQuery(' abc ')).toEqual({ id: 'abc' });
    expect(() => parseVectorQuery('[1, "a"]')).toThrow(/JSON array/);
  });

  it('escapes identifiers', () => {
    expect(quoteIdentifier('a`b')).toBe('`a``b`');
  });
});
