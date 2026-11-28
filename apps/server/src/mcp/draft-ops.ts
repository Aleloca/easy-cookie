import { catalogToService, findCatalogEntry } from '@easy-cookie/core/catalog';
import { ApiError, badRequest, notFound } from '../lib/errors.js';

export type DraftOp =
  | { op: 'add_catalog_service'; id: string; key?: string; category?: string }
  | { op: 'remove_service'; key: string }
  | { op: 'set_texts'; lang: string; path: string; value: string };

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);
const has = (o: Obj, k: string) => Object.prototype.hasOwnProperty.call(o, k);

function invalid(message: string) {
  return badRequest(message, 'invalid_op');
}

/**
 * Applies the ops in order to a deep copy of `config` and returns the copy.
 * Throws ApiError on the first failing op (the input is never mutated).
 */
export function applyDraftOps(config: unknown, ops: DraftOp[]): Obj {
  const out = JSON.parse(JSON.stringify(config ?? {})) as Obj;
  for (const op of ops) {
    if (op.op === 'add_catalog_service') {
      const entry = findCatalogEntry(op.id);
      if (!entry) throw notFound(`Catalog service not found: ${op.id}`);
      const key = op.key ?? op.id;
      if (FORBIDDEN.has(key)) throw invalid(`Invalid service key: ${key}`);
      const services = isObj(out.services) ? out.services : (out.services = {}) as Obj;
      if (has(services, key)) throw new ApiError(409, 'service_exists', `Service already exists: ${key}`);
      const service = catalogToService(entry) as unknown as Obj;
      if (op.category !== undefined) {
        const cats = isObj(out.categories) ? out.categories : {};
        if (!has(cats, op.category)) throw invalid(`Unknown category: ${op.category}`);
        service.category = op.category;
      }
      services[key] = service;
    } else if (op.op === 'remove_service') {
      const services = isObj(out.services) ? out.services : {};
      if (!has(services, op.key)) throw notFound(`Service not found: ${op.key}`);
      delete services[op.key];
    } else {
      const segments = op.path.split('.');
      if (!op.lang || FORBIDDEN.has(op.lang)) throw invalid('Invalid lang');
      if (segments.some((s) => !s || FORBIDDEN.has(s))) throw invalid(`Invalid path: ${op.path}`);
      // The config stores UI texts under `texts[lang]`.
      if (!isObj(out.texts)) out.texts = {};
      let node = out.texts as Obj;
      for (const seg of [op.lang, ...segments.slice(0, -1)]) {
        if (!has(node, seg) || !isObj(node[seg])) node[seg] = {};
        node = node[seg] as Obj;
      }
      node[segments[segments.length - 1]] = op.value;
    }
  }
  return out;
}
