import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ENTRY_FILENAME,
  expectedMediaBucketName,
  expectedWorkerName,
  KV_NAMESPACE_ID_PATTERN,
  PLACEHOLDER_KV_NAMESPACE_ID,
} from './contract';
import type {
  AppClass,
  DeployEnv,
  EffectiveWranglerConfig,
  HtmlHandling,
  SnapshotAssetsConfig,
  SnapshotConfig,
} from './types';

export interface EmittedSnapshot {
  snapshotPath: string;
  checksumPath: string;
  sha256: string;
  snapshot: SnapshotConfig;
}

export interface VerifiedSnapshot {
  snapshotPath: string;
  sha256: string;
  snapshot: SnapshotConfig;
}

export function sha256Buffer(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export async function sha256File(filePath: string): Promise<string> {
  if (!existsSync(filePath)) {
    throw new Error(`file not found for SHA-256 verification: ${filePath}`);
  }
  const bytes = await readFile(filePath);
  return sha256Buffer(bytes);
}

async function writeAtomicFile(targetPath: string, content: string): Promise<void> {
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o644 });
  await rename(tmpPath, targetPath);
}

export function buildSnapshotConfig(params: {
  effective: EffectiveWranglerConfig;
  appSlug: string;
  appClass: AppClass;
  environment: DeployEnv;
  configDir: string;
  tagsNamespaceId?: string;
}): SnapshotConfig {
  const { effective, appSlug, appClass, environment, configDir, tagsNamespaceId } = params;
  const assetsRaw = effective.assets as Record<string, unknown> | undefined;
  if (!assetsRaw || typeof assetsRaw.directory !== 'string') {
    throw new Error('resolved assets.directory is required to build release snapshot');
  }

  const assets: SnapshotAssetsConfig = {
    binding: 'ASSETS',
    directory: path.resolve(configDir, assetsRaw.directory),
    not_found_handling: 'none',
  };
  if (typeof assetsRaw.html_handling === 'string') {
    assets.html_handling = assetsRaw.html_handling as HtmlHandling;
  }
  if (typeof assetsRaw.run_worker_first === 'boolean') {
    assets.run_worker_first = assetsRaw.run_worker_first;
  } else if (Array.isArray(assetsRaw.run_worker_first)) {
    assets.run_worker_first = [...(assetsRaw.run_worker_first as string[])];
  }

  const snapshot: SnapshotConfig = {
    name: expectedWorkerName(appSlug, environment),
    main: path.resolve(configDir, ENTRY_FILENAME),
    no_bundle: true,
    find_additional_modules: false,
    compatibility_date: String(effective.compatibility_date),
    assets,
    workers_dev: environment === 'preview',
    preview_urls: true,
  };

  if (appClass === 'worker_backend') {
    if (
      typeof tagsNamespaceId !== 'string' ||
      !KV_NAMESPACE_ID_PATTERN.test(tagsNamespaceId) ||
      tagsNamespaceId === PLACEHOLDER_KV_NAMESPACE_ID
    ) {
      throw new Error(
        'tagsNamespaceId must be a non-placeholder 32-character lowercase hex KV namespace id for worker_backend',
      );
    }
    snapshot.kv_namespaces = [{ binding: 'TAGS', id: tagsNamespaceId }];
  } else {
    snapshot.r2_buckets = [
      {
        binding: 'MEDIA_BUCKET',
        bucket_name: expectedMediaBucketName(appSlug, environment),
      },
    ];
  }

  const obs = effective.observability as { enabled?: boolean } | undefined;
  if (obs && obs.enabled === false) {
    snapshot.observability = { enabled: false };
  }

  return snapshot;
}

/**
 * Emit canonical P4 release snapshot `build/releases/<env>/wrangler.release.json`
 * and its `.sha256` sidecar atomically.
 */
export async function emitReleaseSnapshot(params: {
  workingDir: string;
  configDir: string;
  effective: EffectiveWranglerConfig;
  appSlug: string;
  appClass: AppClass;
  environment: DeployEnv;
  tagsNamespaceId?: string;
}): Promise<EmittedSnapshot> {
  const snapshot = buildSnapshotConfig(params);
  const releaseDir = path.resolve(params.workingDir, 'build', 'releases', params.environment);
  await mkdir(releaseDir, { recursive: true });

  const snapshotPath = path.join(releaseDir, 'wrangler.release.json');
  const checksumPath = `${snapshotPath}.sha256`;
  const serialized = `${JSON.stringify(snapshot, null, 2)}\n`;
  const sha256 = sha256Buffer(serialized);

  await writeAtomicFile(snapshotPath, serialized);
  await writeAtomicFile(checksumPath, `${sha256}\n`);

  return { snapshotPath, checksumPath, sha256, snapshot };
}

/**
 * Re-hash `wrangler.release.json` and verify it matches `.sha256` sidecar.
 */
export async function verifySnapshotIntegrity(snapshotPath: string): Promise<VerifiedSnapshot> {
  const resolvedPath = path.resolve(snapshotPath);
  const checksumPath = `${resolvedPath}.sha256`;
  if (!existsSync(resolvedPath)) {
    throw new Error(`release snapshot not found: ${resolvedPath}`);
  }
  if (!existsSync(checksumPath)) {
    throw new Error(`release snapshot checksum sidecar not found: ${checksumPath}`);
  }

  const expected = (await readFile(checksumPath, 'utf8')).trim();
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new Error(`invalid SHA-256 sidecar format at ${checksumPath}`);
  }

  const actualBytes = await readFile(resolvedPath);
  const actual = sha256Buffer(actualBytes);
  if (actual !== expected) {
    throw new Error(
      `release snapshot failed integrity check (expected ${expected.slice(0, 12)}..., got ${actual.slice(0, 12)}...)`,
    );
  }

  let parsed: SnapshotConfig;
  try {
    parsed = JSON.parse(actualBytes.toString('utf8')) as SnapshotConfig;
  } catch (error) {
    throw new Error(
      `release snapshot is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return {
    snapshotPath: resolvedPath,
    sha256: actual,
    snapshot: parsed,
  };
}
