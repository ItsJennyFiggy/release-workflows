import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PLACEHOLDER_KV_NAMESPACE_ID } from '../../src/cloudflare/contract';
import {
  buildSnapshotConfig,
  emitReleaseSnapshot,
  verifySnapshotIntegrity,
} from '../../src/cloudflare/snapshot';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cf-snapshot-test-'));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, 'static'), { recursive: true });
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('snapshot emission and integrity', () => {
  it('emits flattened canonical snapshot + sha256 sidecar for worker_backend and verifies integrity', async () => {
    const dir = createTempDir();
    const realKvId = '71d94595c80547b8a63712de8c4a12b4';

    const emitted = await emitReleaseSnapshot({
      workingDir: dir,
      configDir: dir,
      appSlug: 'nfc',
      appClass: 'worker_backend',
      environment: 'production',
      tagsNamespaceId: realKvId,
      effective: {
        name: 'nfc-production',
        main: 'worker.mjs',
        compatibility_date: '2026-11-01',
        assets: {
          binding: 'ASSETS',
          directory: 'static',
          html_handling: 'none',
          not_found_handling: 'none',
          run_worker_first: ['/api/*', '/trigger'],
        },
        observability: { enabled: false },
      },
    });

    expect(emitted.snapshotPath).toBe(
      path.join(dir, 'build', 'releases', 'production', 'wrangler.release.json'),
    );
    expect(emitted.snapshot).toEqual({
      name: 'nfc-production',
      main: path.join(dir, 'worker.mjs'),
      no_bundle: true,
      find_additional_modules: false,
      compatibility_date: '2026-11-01',
      assets: {
        binding: 'ASSETS',
        directory: path.join(dir, 'static'),
        html_handling: 'none',
        not_found_handling: 'none',
        run_worker_first: ['/api/*', '/trigger'],
      },
      kv_namespaces: [{ binding: 'TAGS', id: realKvId }],
      workers_dev: false,
      preview_urls: true,
      observability: { enabled: false },
    });
    expect('env' in emitted.snapshot).toBe(false);

    const sidecar = readFileSync(emitted.checksumPath, 'utf8').trim();
    expect(sidecar).toBe(emitted.sha256);

    const verified = await verifySnapshotIntegrity(emitted.snapshotPath);
    expect(verified.sha256).toBe(emitted.sha256);
    expect(verified.snapshot.kv_namespaces?.[0]?.id).toBe(realKvId);
  });

  it('emits static_site snapshot with MEDIA_BUCKET and boolean run_worker_first', async () => {
    const dir = createTempDir();
    const emitted = await emitReleaseSnapshot({
      workingDir: dir,
      configDir: dir,
      appSlug: 'gallery',
      appClass: 'static_site',
      environment: 'preview',
      effective: {
        name: 'gallery-preview',
        main: 'worker.mjs',
        compatibility_date: '2026-11-01',
        assets: {
          binding: 'ASSETS',
          directory: 'static',
          not_found_handling: 'none',
          run_worker_first: false,
        },
      },
    });

    expect(emitted.snapshot.workers_dev).toBe(true);
    expect(emitted.snapshot.kv_namespaces).toBeUndefined();
    expect(emitted.snapshot.r2_buckets).toEqual([
      { binding: 'MEDIA_BUCKET', bucket_name: 'gallery-preview-media' },
    ]);
    expect(emitted.snapshot.assets.run_worker_first).toBe(false);
  });

  it('rejects missing, malformed, or placeholder tagsNamespaceId for worker_backend', () => {
    const dir = createTempDir();
    const base = {
      workingDir: dir,
      configDir: dir,
      appSlug: 'nfc',
      appClass: 'worker_backend' as const,
      environment: 'preview' as const,
      effective: {
        compatibility_date: '2026-11-01',
        assets: { binding: 'ASSETS', directory: 'static', not_found_handling: 'none' },
      },
    };

    expect(() => buildSnapshotConfig(base)).toThrow(/32-character lowercase hex/);
    expect(() =>
      buildSnapshotConfig({ ...base, tagsNamespaceId: PLACEHOLDER_KV_NAMESPACE_ID }),
    ).toThrow(/non-placeholder/);
    expect(() => buildSnapshotConfig({ ...base, tagsNamespaceId: 'not-hex' })).toThrow(
      /32-character lowercase hex/,
    );
  });

  it('fails integrity verification when snapshot or sidecar is tampered or missing', async () => {
    const dir = createTempDir();
    const emitted = await emitReleaseSnapshot({
      workingDir: dir,
      configDir: dir,
      appSlug: 'gallery',
      appClass: 'static_site',
      environment: 'preview',
      effective: {
        compatibility_date: '2026-11-01',
        assets: { binding: 'ASSETS', directory: 'static', not_found_handling: 'none' },
      },
    });

    // Tamper snapshot bytes
    writeFileSync(emitted.snapshotPath, `${readFileSync(emitted.snapshotPath, 'utf8')} `, 'utf8');
    await expect(verifySnapshotIntegrity(emitted.snapshotPath)).rejects.toThrow(
      /failed integrity check/,
    );

    // Invalid sidecar format
    writeFileSync(emitted.checksumPath, 'not-a-sha256\n', 'utf8');
    await expect(verifySnapshotIntegrity(emitted.snapshotPath)).rejects.toThrow(
      /invalid SHA-256 sidecar/,
    );

    // Missing sidecar and missing file
    rmSync(emitted.checksumPath);
    await expect(verifySnapshotIntegrity(emitted.snapshotPath)).rejects.toThrow(
      /checksum sidecar not found/,
    );
    await expect(verifySnapshotIntegrity(path.join(dir, 'nope.json'))).rejects.toThrow(
      /snapshot not found/,
    );
  });
});
