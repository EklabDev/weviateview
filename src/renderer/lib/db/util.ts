import type { PropertyInfo } from './types';

function typeOf(value: unknown): string {
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'number';
  if (typeof value === 'string') return 'text';
  return 'json';
}

function valueType(value: unknown): string {
  if (!Array.isArray(value)) return typeOf(value);
  const types = [...new Set(value.map(typeOf))];
  if (types.length === 1 && types[0] !== 'json') return `${types[0]}[]`;
  if (types.length === 2 && types.includes('int') && types.includes('number')) return 'number[]';
  return 'json';
}

/** Works out fields and types from sample objects, for databases without a schema. */
export function inferProperties(samples: Record<string, unknown>[]): PropertyInfo[] {
  const types = new Map<string, string>();
  for (const sample of samples) {
    for (const [name, value] of Object.entries(sample)) {
      if (value === null || value === undefined) continue;
      const next = valueType(value);
      const current = types.get(name);
      if (!current || current === next) {
        types.set(name, next);
      } else if ([current, next].every((t) => t === 'int' || t === 'number')) {
        types.set(name, 'number');
      } else {
        // Mixed types: editing as JSON is the only form that keeps the real type.
        types.set(name, 'json');
      }
    }
  }
  return [...types].map(([name, type]) => ({ name, dataType: [type] }));
}

export type VectorQuery = { vector: number[] } | { id: string };

/** Reads a search box value as a JSON vector or, failing that, as an object ID. */
export function parseVectorQuery(input: string): VectorQuery {
  const text = input.trim();
  if (!text.startsWith('[')) return { id: text };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('The vector must be a JSON array of numbers, such as [0.1, 0.2]');
  }
  if (!Array.isArray(parsed) || !parsed.length || !parsed.every((n) => typeof n === 'number')) {
    throw new Error('The vector must be a JSON array of numbers, such as [0.1, 0.2]');
  }
  return { vector: parsed };
}

export function quoteIdentifier(name: string): string {
  return `\`${name.replace(/`/g, '``')}\``;
}

/** Whether a stored value has the type its field claims, so that a form can edit it safely. */
export function matchesType(value: unknown, type: string): boolean {
  if (value === null || value === undefined || type === 'json') return true;
  if (type.endsWith('[]')) {
    return Array.isArray(value) && value.every((item) => matchesType(item, type.slice(0, -2)));
  }
  if (type === 'int' || type === 'number') return typeof value === 'number';
  if (type === 'boolean') return typeof value === 'boolean';
  return typeof value === 'string';
}
