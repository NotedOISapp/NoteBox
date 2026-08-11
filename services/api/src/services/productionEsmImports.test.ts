import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(absolutePath);
    return entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [absolutePath] : [];
  });
}

describe('production ESM imports', () => {
  it('uses Node-resolvable extensions for every relative production import', () => {
    const violations = sourceFiles(sourceRoot).flatMap((file) => {
      const source = fs.readFileSync(file, 'utf8');
      return [...source.matchAll(/(?:from\s+|import\()(['"])(\.\.?\/[^'"\n]+)\1/g)]
        .filter((match) => !/\.(?:js|json)$/.test(match[2]))
        .map((match) => `${path.relative(sourceRoot, file).replaceAll('\\', '/')}:${match[2]}`);
    });

    expect(violations).toEqual([]);
  });
});
