import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SnapshotConfig, WranglerVersionView } from '../../src/cloudflare/types';
import { verifyVersionView, writeReleaseReport } from '../../src/cloudflare/verify';

const tempDirs: string[] = [];

const VERSION_UUID = '2180c345-9be5-42d8-bac7-8f03010605fd';
const TAGS_KV_ID = '71d94595c80547b8a63712de8c4a12b4';

function buildWorkerBackendSnapshot(dir: string): SnapshotConfig {
  return {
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
      run_worker_first: ['/api/*', '/trigger', '/trigger/*'],
    },
    kv_namespaces: [{ binding: 'TAGS', id: TAGS_KV_ID }],
    workers_dev: false,
    preview_urls: true,
  };
}

/**
 * Matches the real Wrangler 4 `versions view --json` payload shape from
 * `nfc-todoist-bridge/build/releases/prod/version-2180c345-9be5-42d8-bac7-8f03010605fd.json`.
 */
function buildWrangler4VersionView() {
  return {
    id: VERSION_UUID,
    number: 8,
    metadata: {
      created_on: '2026-12-03T06:47:44.267872Z',
      source: 'wrangler',
      has_preview: true,
    },
    annotations: {
      'workers/triggered_by': 'version_upload',
    },
    resources: {
      script: {
        etag: '1efad0b592a3e205fbec7ed4dc35a4265f99ba36d3c05bea09b39d644e513145',
        handlers: ['fetch'],
        last_deployed_from: 'wrangler',
      },
      script_runtime: {
        assets: {
          html_handling: 'none',
          not_found_handling: 'none',
          static_routing: {
            user_worker: ['/api/*', '/trigger', '/trigger/*'],
          },
          serve_directly: true as boolean,
          raw_run_worker_first: ['/api/*', '/trigger', '/trigger/*'] as string[],
          base_path: '/',
        },
        compatibility_date: '2026-11-01',
        usage_model: 'standard',
      },
      bindings: [
        { name: 'ASSETS', type: 'assets' },
        { name: 'TAGS', namespace_id: TAGS_KV_ID, type: 'kv_namespace' },
        { name: 'TODOIST_API_TOKEN', type: 'secret_text' },
      ] as Array<{ name: string; type: string; namespace_id?: string; bucket_name?: string }>,
    },
  } satisfies WranglerVersionView & { resources: NonNullable<WranglerVersionView['resources']> };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('verifyVersionView (P5)', () => {
  it('verifies Wrangler 4 worker_backend version view including runtime assets and bindings', () => {
    const summary = verifyVersionView({
      view: buildWrangler4VersionView(),
      expectedVersionId: VERSION_UUID,
      snapshot: buildWorkerBackendSnapshot('/repo'),
      appSlug: 'nfc',
      appClass: 'worker_backend',
      environment: 'production',
      tagsNamespaceId: TAGS_KV_ID,
      expectedSecretNames: ['TODOIST_API_TOKEN'],
    });

    expect(summary).toEqual({
      versionId: VERSION_UUID,
      scriptEtag: '1efad0b592a3e205fbec7ed4dc35a4265f99ba36d3c05bea09b39d644e513145',
      handlers: ['fetch'],
      compatibilityDate: '2026-11-01',
    });
  });

  it('verifies static_site version view with MEDIA_BUCKET binding', () => {
    const view = buildWrangler4VersionView();
    view.resources.bindings = [
      { name: 'ASSETS', type: 'assets' },
      { name: 'MEDIA_BUCKET', type: 'r2_bucket', bucket_name: 'blog-preview-media' },
    ];
    const snapshot: SnapshotConfig = {
      name: 'blog-preview',
      main: '/repo/worker.mjs',
      no_bundle: true,
      find_additional_modules: false,
      compatibility_date: '2026-11-01',
      assets: {
        binding: 'ASSETS',
        directory: '/repo/static',
        not_found_handling: 'none',
      },
      r2_buckets: [{ binding: 'MEDIA_BUCKET', bucket_name: 'blog-preview-media' }],
      workers_dev: true,
      preview_urls: true,
    };

    const summary = verifyVersionView({
      view,
      expectedVersionId: VERSION_UUID,
      snapshot,
      appSlug: 'blog',
      appClass: 'static_site',
      environment: 'preview',
    });
    expect(summary.versionId).toBe(VERSION_UUID);
  });

  it('verifies boolean run_worker_first via raw_run_worker_first and serve_directly', () => {
    const baseView = buildWrangler4VersionView();
    baseView.resources.bindings = [
      { name: 'ASSETS', type: 'assets' },
      { name: 'MEDIA_BUCKET', type: 'r2_bucket', bucket_name: 'blog-preview-media' },
    ];
    const snapshot: SnapshotConfig = {
      name: 'blog-preview',
      main: '/repo/worker.mjs',
      no_bundle: true,
      find_additional_modules: false,
      compatibility_date: '2026-11-01',
      assets: {
        binding: 'ASSETS',
        directory: '/repo/static',
        not_found_handling: 'none',
        run_worker_first: false,
      },
      r2_buckets: [{ binding: 'MEDIA_BUCKET', bucket_name: 'blog-preview-media' }],
      workers_dev: true,
      preview_urls: true,
    };

    // Match via raw_run_worker_first: false
    const viewWithRawBool = structuredClone(baseView);
    (
      viewWithRawBool.resources.script_runtime.assets as Record<string, unknown>
    ).raw_run_worker_first = false;
    expect(
      verifyVersionView({
        view: viewWithRawBool,
        expectedVersionId: VERSION_UUID,
        snapshot,
        appSlug: 'blog',
        appClass: 'static_site',
        environment: 'preview',
      }).versionId,
    ).toBe(VERSION_UUID);

    // Match via serve_directly: true when raw_run_worker_first is omitted
    const viewWithServeDirectly = structuredClone(baseView);
    delete (viewWithServeDirectly.resources.script_runtime.assets as Record<string, unknown>)
      .raw_run_worker_first;
    viewWithServeDirectly.resources.script_runtime.assets.serve_directly = true;
    expect(
      verifyVersionView({
        view: viewWithServeDirectly,
        expectedVersionId: VERSION_UUID,
        snapshot,
        appSlug: 'blog',
        appClass: 'static_site',
        environment: 'preview',
      }).versionId,
    ).toBe(VERSION_UUID);

    // Reject boolean raw_run_worker_first mismatch
    (
      viewWithRawBool.resources.script_runtime.assets as Record<string, unknown>
    ).raw_run_worker_first = true;
    expect(() =>
      verifyVersionView({
        view: viewWithRawBool,
        expectedVersionId: VERSION_UUID,
        snapshot,
        appSlug: 'blog',
        appClass: 'static_site',
        environment: 'preview',
      }),
    ).toThrow(/raw_run_worker_first true does not match snapshot false/);

    // Reject serve_directly conflict
    viewWithServeDirectly.resources.script_runtime.assets.serve_directly = false;
    expect(() =>
      verifyVersionView({
        view: viewWithServeDirectly,
        expectedVersionId: VERSION_UUID,
        snapshot,
        appSlug: 'blog',
        appClass: 'static_site',
        environment: 'preview',
      }),
    ).toThrow(/serve_directly false conflicts with snapshot run_worker_first=false/);

    // Reject missing both raw_run_worker_first and serve_directly
    delete (viewWithServeDirectly.resources.script_runtime.assets as Record<string, unknown>)
      .serve_directly;
    expect(() =>
      verifyVersionView({
        view: viewWithServeDirectly,
        expectedVersionId: VERSION_UUID,
        snapshot,
        appSlug: 'blog',
        appClass: 'static_site',
        environment: 'preview',
      }),
    ).toThrow(/raw_run_worker_first \/ serve_directly is missing/);
  });

  it('rejects mismatched version id, missing script etag/fetch handler, or runtime asset drift', () => {
    const snapshot = buildWorkerBackendSnapshot('/repo');

    const badView = buildWrangler4VersionView();
    badView.id = '00000000-0000-0000-0000-000000000000';
    badView.resources.script.etag = '';
    badView.resources.script.handlers = ['scheduled'];
    badView.resources.script_runtime.compatibility_date = '2025-01-01';
    badView.resources.script_runtime.assets.not_found_handling = '404-page';
    badView.resources.script_runtime.assets.html_handling = 'auto-trailing-slash';
    badView.resources.script_runtime.assets.raw_run_worker_first = ['/api/*'];

    expect(() =>
      verifyVersionView({
        view: badView,
        expectedVersionId: VERSION_UUID,
        snapshot,
        appSlug: 'nfc',
        appClass: 'worker_backend',
        environment: 'production',
        tagsNamespaceId: TAGS_KV_ID,
      }),
    ).toThrow(
      /version view id .* does not match[\s\S]*etag is missing or empty[\s\S]*handlers must include "fetch"[\s\S]*compatibility_date[\s\S]*not_found_handling[\s\S]*html_handling[\s\S]*raw_run_worker_first/,
    );
  });

  it('rejects wrong namespace_id, wrong bucket_name, missing secrets, and unexpected non-secret bindings', () => {
    const snapshot = buildWorkerBackendSnapshot('/repo');

    const wrongBindingsView = buildWrangler4VersionView();
    wrongBindingsView.resources.bindings = [
      { name: 'ASSETS', type: 'assets' },
      { name: 'TAGS', namespace_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', type: 'kv_namespace' },
      { name: 'EXTRA_DB', type: 'd1' },
    ];

    expect(() =>
      verifyVersionView({
        view: wrongBindingsView,
        expectedVersionId: VERSION_UUID,
        snapshot,
        appSlug: 'nfc',
        appClass: 'worker_backend',
        environment: 'production',
        tagsNamespaceId: TAGS_KV_ID,
        expectedSecretNames: ['TODOIST_API_TOKEN'],
      }),
    ).toThrow(
      /namespace_id does not match[\s\S]*unexpected non-secret binding "EXTRA_DB"[\s\S]*expected secret_text binding "TODOIST_API_TOKEN" is missing/,
    );

    const wrongR2View = buildWrangler4VersionView();
    wrongR2View.resources.bindings = [
      { name: 'ASSETS', type: 'assets' },
      { name: 'MEDIA_BUCKET', type: 'r2_bucket', bucket_name: 'wrong-bucket' },
    ];
    expect(() =>
      verifyVersionView({
        view: wrongR2View,
        expectedVersionId: VERSION_UUID,
        snapshot,
        appSlug: 'blog',
        appClass: 'static_site',
        environment: 'preview',
      }),
    ).toThrow(/bucket_name "wrong-bucket" does not match "blog-preview-media"/);

    // Missing bindings array, missing ASSETS, missing TAGS/MEDIA_BUCKET, missing runtime.assets
    const minimalBadView = {
      id: VERSION_UUID,
      resources: {
        script: { etag: 'e', handlers: ['fetch'] },
        script_runtime: { compatibility_date: '2026-11-01' },
        bindings: [],
      },
    };
    expect(() =>
      verifyVersionView({
        view: minimalBadView,
        expectedVersionId: VERSION_UUID,
        snapshot,
        appSlug: 'nfc',
        appClass: 'worker_backend',
        environment: 'production',
        tagsNamespaceId: TAGS_KV_ID,
      }),
    ).toThrow(
      /script_runtime\.assets is missing[\s\S]*expected exactly 1 ASSETS binding, found 0[\s\S]*expected exactly 1 TAGS kv_namespace binding, found 0/,
    );

    expect(() =>
      verifyVersionView({
        view: {
          id: VERSION_UUID,
          resources: {
            script: { etag: 'e', handlers: ['fetch'] },
            script_runtime: {
              compatibility_date: '2026-11-01',
              assets: { not_found_handling: 'none' },
            },
            bindings: [],
          },
        },
        expectedVersionId: VERSION_UUID,
        snapshot: {
          ...snapshot,
          assets: { binding: 'ASSETS', directory: '/repo/static', not_found_handling: 'none' },
        },
        appSlug: 'blog',
        appClass: 'static_site',
        environment: 'preview',
      }),
    ).toThrow(/expected exactly 1 MEDIA_BUCKET r2_bucket binding, found 0/);

    expect(() =>
      verifyVersionView({
        view: null as unknown as WranglerVersionView,
        expectedVersionId: VERSION_UUID,
        snapshot,
        appSlug: 'nfc',
        appClass: 'worker_backend',
        environment: 'production',
      }),
    ).toThrow(/version view payload must be an object/);
  });
});

describe('writeReleaseReport', () => {
  it('writes redacted report-<uuid>.json and deploy-<uuid>.json without leaking secrets or KV IDs', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cf-report-test-'));
    tempDirs.push(dir);
    const entryPath = path.join(dir, 'worker.mjs');
    writeFileSync(entryPath, 'export default { fetch() { return new Response("ok"); } };\n');

    const snapshot = buildWorkerBackendSnapshot(dir);
    const verified = {
      versionId: VERSION_UUID,
      scriptEtag: 'etag123',
      handlers: ['fetch'],
      compatibilityDate: '2026-11-01',
    };

    const uploadReport = await writeReleaseReport({
      workingDir: dir,
      mode: 'upload',
      environment: 'production',
      appSlug: 'nfc',
      appClass: 'worker_backend',
      snapshot,
      snapshotSha256: 'a'.repeat(64),
      entryPath,
      entrySha256: 'b'.repeat(64),
      verified,
      previewUrl: 'https://preview.example.workers.dev',
      expectedSecretNames: ['TODOIST_API_TOKEN'],
      now: new Date('2026-12-07T00:00:00.000Z'),
    });

    expect(uploadReport.reportPath).toBe(
      path.join(dir, 'build', 'releases', 'production', `report-${VERSION_UUID}.json`),
    );
    const uploadText = readFileSync(uploadReport.reportPath, 'utf8');
    expect(uploadText).not.toContain(TAGS_KV_ID);
    expect(uploadReport.report.configuration.secrets_values_redacted).toBe(true);
    expect(uploadReport.report.configuration.tags_namespace_id_recorded).toBe(false);
    expect(uploadReport.report.configuration.secrets_configured).toEqual(['TODOIST_API_TOKEN']);

    const deployReport = await writeReleaseReport({
      workingDir: dir,
      mode: 'deploy',
      environment: 'production',
      appSlug: 'nfc',
      appClass: 'worker_backend',
      snapshot,
      snapshotSha256: 'a'.repeat(64),
      entryPath,
      entrySha256: 'b'.repeat(64),
      verified,
      expectedSecretNames: ['TODOIST_API_TOKEN'],
    });

    expect(deployReport.reportPath).toBe(
      path.join(dir, 'build', 'releases', 'production', `deploy-${VERSION_UUID}.json`),
    );
  });
});
