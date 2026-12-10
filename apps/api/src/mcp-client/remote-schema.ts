import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { z } from 'zod';
import type { JsonSchemaType } from '@modelcontextprotocol/sdk/validation';

const scalar = new Set([
  'type',
  'description',
  'title',
  'default',
  'enum',
  'const',
  'required',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
]);
const unions = new Set(['anyOf', 'oneOf', 'allOf']);
const reserved = new Set(['__proto__', 'prototype', 'constructor']);
const patterns = new Set([
  '^s_[a-f0-9]{12}_\\d{1,2}$',
  ...[
    z.uuid(),
    z.iso.date(),
    z.iso.datetime(),
    z.iso.datetime({ offset: true }),
  ]
    .map((schema) => z.toJSONSchema(schema, { target: 'draft-7' }).pattern)
    .filter((pattern): pattern is string => typeof pattern === 'string'),
]);

export function remoteValidator(
  validator: AjvJsonSchemaValidator,
  schema: unknown,
  strictInput = false,
) {
  if (Buffer.byteLength(JSON.stringify(schema)) > 16_384)
    throw new Error('Invalid remote schema');
  function visit(value: unknown, depth: number, root = false): JsonSchemaType {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      depth > 7
    )
      throw new Error('Invalid remote schema');
    const entries = Object.entries(value);
    if (entries.length > 30) throw new Error('Invalid remote schema');
    for (const [key, child] of entries) {
      if (key === 'properties') {
        if (!child || typeof child !== 'object' || Array.isArray(child))
          throw new Error('Invalid remote schema');
        for (const [name, property] of Object.entries(child)) {
          if (reserved.has(name)) throw new Error('Invalid remote schema');
          visit(property, depth + 1);
        }
      } else if (unions.has(key)) {
        if (!Array.isArray(child) || child.length > 8)
          throw new Error('Invalid remote schema');
        for (const branch of child) visit(branch, depth + 1);
      } else if (key === 'items') {
        visit(child, depth + 1);
      } else if (
        !scalar.has(key) &&
        !(
          key === 'format' &&
          ['uuid', 'date-time', 'uri', 'date'].includes(child)
        ) &&
        !(key === 'pattern' && patterns.has(child)) &&
        !(key === 'additionalProperties' && typeof child === 'boolean')
      )
        throw new Error('Unsupported remote schema');
    }
    if (root && (!('type' in value) || value.type !== 'object'))
      throw new Error('Invalid remote tool schema');
    return root && strictInput
      ? { ...value, additionalProperties: false }
      : (value as JsonSchemaType);
  }
  return validator.getValidator(visit(schema, 0, true));
}
