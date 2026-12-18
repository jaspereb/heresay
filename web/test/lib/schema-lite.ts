// A small JSON Schema (2020-12) validator for the keywords protocol/schema/*.json use, so the tests need no extra package.
// It throws on any keyword it doesn't know, so a schema can't silently rely on one it ignores.

export type Schema = boolean | { [k: string]: unknown };

const IGNORED = new Set(['$schema', '$id', '$comment', 'title', 'description', '$defs']);
const KNOWN = new Set([
  '$ref', 'type', 'properties', 'required', 'additionalProperties', 'propertyNames', 'items', 'minItems', 'maxItems',
  'enum', 'const', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'exclusiveMinimum', 'oneOf', 'anyOf', 'not',
]);

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}
function isType(v: unknown, t: string): boolean {
  switch (t) {
    case 'null': return v === null;
    case 'boolean': return typeof v === 'boolean';
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return Number.isInteger(v);
    case 'array': return Array.isArray(v);
    case 'object': return typeOf(v) === 'object';
    default: throw new Error(`schema-lite: unknown type ${t}`);
  }
}

export function validate(root: Schema, value: unknown): string[] {
  const errors: string[] = [];
  const resolve = (ref: string): Schema => {
    const m = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(ref);
    if (!m || typeof root !== 'object' || !root.$defs) throw new Error(`schema-lite: unsupported $ref ${ref}`);
    const def = (root.$defs as Record<string, Schema>)[m[1]!];
    if (def === undefined) throw new Error(`schema-lite: missing $defs/${m[1]}`);
    return def;
  };
  const check = (s: Schema, v: unknown, path: string, out: string[]): void => {
    if (s === true) return;
    if (s === false) { out.push(`${path}: not allowed`); return; }
    for (const k of Object.keys(s)) if (!IGNORED.has(k) && !KNOWN.has(k)) throw new Error(`schema-lite: unsupported keyword ${k}`);
    if (typeof s.$ref === 'string') check(resolve(s.$ref), v, path, out);
    if (s.type !== undefined) {
      const types = Array.isArray(s.type) ? (s.type as string[]) : [s.type as string];
      if (!types.some(t => isType(v, t))) { out.push(`${path}: expected ${types.join(' or ')}, got ${typeOf(v)}`); return; }
    }
    if (s.const !== undefined && JSON.stringify(v) !== JSON.stringify(s.const)) out.push(`${path}: expected ${JSON.stringify(s.const)}`);
    if (Array.isArray(s.enum) && !s.enum.some(e => JSON.stringify(e) === JSON.stringify(v))) out.push(`${path}: not one of ${JSON.stringify(s.enum)}`);
    if (typeof v === 'string') {
      const len = [...v].length;
      if (typeof s.minLength === 'number' && len < s.minLength) out.push(`${path}: shorter than ${s.minLength}`);
      if (typeof s.maxLength === 'number' && len > s.maxLength) out.push(`${path}: longer than ${s.maxLength}`);
      if (typeof s.pattern === 'string' && !new RegExp(s.pattern, 'u').test(v)) out.push(`${path}: does not match ${s.pattern}`);
    }
    if (typeof v === 'number') {
      if (typeof s.minimum === 'number' && v < s.minimum) out.push(`${path}: below ${s.minimum}`);
      if (typeof s.maximum === 'number' && v > s.maximum) out.push(`${path}: above ${s.maximum}`);
      if (typeof s.exclusiveMinimum === 'number' && v <= s.exclusiveMinimum) out.push(`${path}: not above ${s.exclusiveMinimum}`);
    }
    if (Array.isArray(v)) {
      if (typeof s.minItems === 'number' && v.length < s.minItems) out.push(`${path}: fewer than ${s.minItems} items`);
      if (typeof s.maxItems === 'number' && v.length > s.maxItems) out.push(`${path}: more than ${s.maxItems} items`);
      if (s.items !== undefined) v.forEach((x, i) => check(s.items as Schema, x, `${path}[${i}]`, out));
    }
    if (typeOf(v) === 'object') {
      const o = v as Record<string, unknown>;
      const props = (s.properties ?? {}) as Record<string, Schema>;
      for (const r of (s.required ?? []) as string[]) if (!(r in o)) out.push(`${path}: missing ${r}`);
      for (const [k, x] of Object.entries(o)) {
        if (s.propertyNames !== undefined) check(s.propertyNames as Schema, k, `${path}{${k}}`, out);
        if (k in props) check(props[k]!, x, `${path}.${k}`, out);
        else if (s.additionalProperties !== undefined) check(s.additionalProperties as Schema, x, `${path}.${k}`, out);
      }
    }
    if (Array.isArray(s.oneOf)) {
      const passing = (s.oneOf as Schema[]).filter(sub => { const e: string[] = []; check(sub, v, path, e); return e.length === 0; });
      if (passing.length !== 1) out.push(`${path}: matches ${passing.length} of oneOf, needs exactly 1`);
    }
    if (Array.isArray(s.anyOf)) {
      const ok = (s.anyOf as Schema[]).some(sub => { const e: string[] = []; check(sub, v, path, e); return e.length === 0; });
      if (!ok) out.push(`${path}: matches none of anyOf`);
    }
    if (s.not !== undefined) {
      const e: string[] = [];
      check(s.not as Schema, v, path, e);
      if (e.length === 0) out.push(`${path}: matches a "not" schema`);
    }
  };
  check(root, value, '$', errors);
  return errors;
}
