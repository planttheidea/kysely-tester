import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import type { TestProject } from 'vitest/node';
import { buildPackage } from '../../__tests__/__helpers__/build.js';

declare module 'vitest' {
  export interface ProvidedContext {
    /** Path to this package, packed. */
    tarball: string;
  }
}

const PACKAGE_ROOT = join(import.meta.dirname, '..', '..');

let directory: string | undefined;

/**
 * Packs this package exactly as `npm publish` would send it, once for the run.
 *
 * Building first, because the tarball carries `dist` and nothing else.
 */
export async function setup(project: TestProject): Promise<void> {
  directory = await mkdtemp(join(tmpdir(), 'kysely-tester-pack-'));

  const tarball = join(directory, 'package.tgz');

  await buildPackage();
  await execa('yarn', ['pack', '--out', tarball], { cwd: PACKAGE_ROOT });

  project.provide('tarball', tarball);
}

export async function teardown(): Promise<void> {
  if (directory) {
    await rm(directory, { force: true, recursive: true });
  }
}
