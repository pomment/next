import { readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { describe, expect, test } from 'bun:test';
import {
  POMMENT_IMPORT_COMMENTS_PATH,
  POMMENT_IMPORT_FORMAT,
  POMMENT_IMPORT_VERSION,
  serializeImportCommentV1,
  serializeImportManifestV1,
  validateImportPackageV1,
} from '../src/core';
import { buildPackage } from './import-fixture';

interface JsonSchemaNode {
  const?: unknown;
  enum?: unknown[];
  pattern?: string;
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  items?: JsonSchemaNode;
}

const exampleDir = 'skills/pomment-import/examples/minimal';
const schemaDir = 'skills/pomment-import/schema';
const skillDir = resolve('skills/pomment-import');
const scriptExtensions: Record<string, true> = {
  '.cjs': true,
  '.cts': true,
  '.js': true,
  '.jsx': true,
  '.mjs': true,
  '.mts': true,
  '.ts': true,
  '.tsx': true,
};

function sortedKeys(node: JsonSchemaNode | undefined): string[] {
  return Object.keys(node?.properties ?? {}).sort();
}

function sortedValues(values: readonly string[]): string[] {
  return [...values].sort();
}

async function readSchema(name: string): Promise<JsonSchemaNode> {
  const parsed: unknown = await Bun.file(`${schemaDir}/${name}`).json();
  return parsed as JsonSchemaNode;
}

function scriptFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...scriptFiles(path));
    } else if (entry.isFile() && scriptExtensions[extname(entry.name)]) {
      files.push(path);
    }
  }
  return files;
}

describe('examples/minimal', () => {
  test('passes validateImportPackageV1', async () => {
    const manifestBytes = new Uint8Array(await Bun.file(`${exampleDir}/manifest.json`).arrayBuffer());
    const commentsBytes = new Uint8Array(await Bun.file(`${exampleDir}/comments.jsonl`).arrayBuffer());
    const validated = await validateImportPackageV1({ manifestBytes, commentsBytes });
    expect(validated.packageDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(validated.manifest.threads).toHaveLength(1);
    expect(validated.comments).toHaveLength(2);
    expect(validated.comments[1]?.parentSourceId).toBe(validated.comments[0]?.sourceId);
  });
});

describe('JSON Schema freshness', () => {
  test('manifest schema matches the core manifest shape', async () => {
    const schema = await readSchema('manifest-v1.schema.json');
    const { manifest } = await buildPackage({});
    const canonical = JSON.parse(serializeImportManifestV1(manifest)) as Record<string, unknown>;

    expect(sortedKeys(schema)).toEqual(
      sortedValues(['format', 'version', 'generator', 'source', 'counts', 'comments', 'threads']),
    );
    expect(sortedValues(schema.required ?? [])).toEqual(sortedKeys(schema));

    for (const key of ['generator', 'source', 'counts', 'comments']) {
      const nested = canonical[key] as Record<string, unknown>;
      expect(sortedKeys(schema.properties?.[key])).toEqual(sortedValues(Object.keys(nested)));
    }
    expect(sortedKeys(schema.properties?.threads?.items)).toEqual(
      sortedValues(['sourceId', 'slug', 'url', 'title', 'locked']),
    );

    expect(schema.properties?.format?.const).toBe(POMMENT_IMPORT_FORMAT);
    expect(schema.properties?.version?.const).toBe(POMMENT_IMPORT_VERSION);
    expect(schema.properties?.comments?.properties?.path?.const).toBe(POMMENT_IMPORT_COMMENTS_PATH);
    expect(schema.properties?.comments?.properties?.sha256?.pattern).toBe('^[0-9a-f]{64}$');
  });

  test('comment schema matches the core comment shape', async () => {
    const schema = await readSchema('comment-v1.schema.json');
    const { comments } = await buildPackage({});
    const canonical = JSON.parse(serializeImportCommentV1(comments[0])) as Record<string, unknown>;
    const canonicalKeys = sortedValues(Object.keys(canonical));

    expect(sortedKeys(schema)).toEqual(canonicalKeys);
    expect(sortedValues(schema.required ?? [])).toEqual(canonicalKeys);

    const author = canonical.author as Record<string, unknown>;
    expect(sortedValues(Object.keys(author))).toEqual(sortedValues(['kind', 'name', 'email', 'website']));
    expect(sortedKeys(schema.properties?.author)).toEqual(sortedValues(Object.keys(author)));

    expect(schema.properties?.author?.properties?.kind?.const).toBe('commenter');
    expect(schema.properties?.moderation?.enum).toEqual(['visible', 'hidden']);
  });
});

describe('self-contained skill', () => {
  test('imports no external packages or files', () => {
    const transpiler = new Bun.Transpiler({ loader: 'ts' });
    for (const file of scriptFiles(skillDir)) {
      for (const dependency of transpiler.scan(readFileSync(file, 'utf8')).imports) {
        const specifier = dependency.path;
        const target = resolve(dirname(file), specifier);
        const insideSkill = specifier.startsWith('.') && target.startsWith(`${skillDir}${sep}`);
        const runtimeBuiltin = specifier.startsWith('node:') || specifier.startsWith('bun:');
        expect({ file, specifier, allowed: insideSkill || runtimeBuiltin }).toEqual({
          file,
          specifier,
          allowed: true,
        });
      }
    }
  });
});

describe('vendored skill modules stay in sync with core', () => {
  const pairs: Array<readonly [string, string]> = [
    ['src/core/import/v1.ts', 'skills/pomment-import/schema/import-package-v1.ts'],
    ['src/core/support/website.ts', 'skills/pomment-import/schema/website.ts'],
    ['src/runtime-bun/import-package/zip.ts', 'skills/pomment-import/tools/zip.ts'],
  ];

  function codeBody(path: string): string {
    const lines = readFileSync(path, 'utf8').split('\n');
    const body: string[] = [];
    let inImport = false;
    for (const line of lines) {
      if (line.startsWith('import ')) {
        inImport = true;
      }
      if (inImport) {
        if (line.includes(" from '")) {
          inImport = false;
        }
        continue;
      }
      if (line !== '' && !line.trimStart().startsWith('//')) {
        body.push(line);
      }
    }
    return body.join('\n');
  }

  test('each vendored copy is byte-identical to its core source', () => {
    for (const [source, vendored] of pairs) {
      expect(codeBody(vendored)).toBe(codeBody(source));
    }
  });
});
