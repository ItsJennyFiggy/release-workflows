import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ENTRY_FILENAME, expectedMediaBucketName } from './contract';
import type {
  AppClass,
  DeployEnv,
  ReleaseReport,
  SnapshotConfig,
  VersionBinding,
  WranglerVersionView,
} from './types';

export interface VerifyVersionParams {
  view: WranglerVersionView;
  expectedVersionId: string;
  snapshot: SnapshotConfig;
  appSlug: string;
  appClass: AppClass;
  environment: DeployEnv;
  tagsNamespaceId?: string;
  expectedSecretNames?: string[];
}

export interface VerifiedVersionSummary {
  versionId: string;
  scriptEtag: string;
  handlers: string[];
  compatibilityDate: string;
}

function validateBindings(
  bindings: unknown,
  appSlug: string,
  appClass: AppClass,
  environment: DeployEnv,
  tagsNamespaceId: string | undefined,
  expectedSecretNames: string[],
  drift: string[],
): void {
  if (!Array.isArray(bindings)) {
    drift.push('version view resources.bindings is missing or not an array');
    return;
  }

  const typedBindings = bindings as VersionBinding[];
  let assetsCount = 0;
  let tagsCount = 0;
  let mediaBucketCount = 0;
  const secretNamesPresent = new Set<string>();

  for (const binding of typedBindings) {
    if (!binding || typeof binding !== 'object') {
      drift.push('version view contains an invalid binding entry');
      continue;
    }

    if (binding.type === 'secret_text') {
      if (typeof binding.name === 'string' && binding.name.length > 0) {
        secretNamesPresent.add(binding.name);
      }
      continue;
    }

    if (binding.name === 'ASSETS' && binding.type === 'assets') {
      assetsCount += 1;
      continue;
    }

    if (
      appClass === 'worker_backend' &&
      binding.name === 'TAGS' &&
      binding.type === 'kv_namespace'
    ) {
      tagsCount += 1;
      if (binding.namespace_id !== tagsNamespaceId) {
        drift.push('TAGS kv_namespace binding namespace_id does not match expected namespace');
      }
      continue;
    }

    if (
      appClass === 'static_site' &&
      binding.name === 'MEDIA_BUCKET' &&
      binding.type === 'r2_bucket'
    ) {
      mediaBucketCount += 1;
      const expectedBucket = expectedMediaBucketName(appSlug, environment);
      if (binding.bucket_name !== expectedBucket) {
        drift.push(
          `MEDIA_BUCKET r2_bucket binding bucket_name ${JSON.stringify(binding.bucket_name ?? null)} does not match ${JSON.stringify(expectedBucket)}`,
        );
      }
      continue;
    }

    drift.push(
      `unexpected non-secret binding ${JSON.stringify(binding.name ?? null)} of type ${JSON.stringify(binding.type ?? null)}`,
    );
  }

  if (assetsCount !== 1) {
    drift.push(`expected exactly 1 ASSETS binding, found ${assetsCount}`);
  }
  if (appClass === 'worker_backend' && tagsCount !== 1) {
    drift.push(`expected exactly 1 TAGS kv_namespace binding, found ${tagsCount}`);
  }
  if (appClass === 'static_site' && mediaBucketCount !== 1) {
    drift.push(`expected exactly 1 MEDIA_BUCKET r2_bucket binding, found ${mediaBucketCount}`);
  }

  for (const secretName of expectedSecretNames) {
    if (!secretNamesPresent.has(secretName)) {
      drift.push(`expected secret_text binding "${secretName}" is missing from uploaded version`);
    }
  }
}

/**
 * Enforce Wrangler 4 P5 verification on `wrangler versions view <uuid> --json`.
 * Throws a descriptive error if any contract, runtime, asset, or binding check fails.
 */
export function verifyVersionView(params: VerifyVersionParams): VerifiedVersionSummary {
  const {
    view,
    expectedVersionId,
    snapshot,
    appSlug,
    appClass,
    environment,
    tagsNamespaceId,
    expectedSecretNames = [],
  } = params;

  const drift: string[] = [];

  if (!view || typeof view !== 'object') {
    throw new Error('P5 verification failed: version view payload must be an object');
  }

  if (view.id !== expectedVersionId) {
    drift.push(
      `version view id ${JSON.stringify(view.id ?? null)} does not match expected ${JSON.stringify(expectedVersionId)}`,
    );
  }

  const script = view.resources?.script;
  const etag = script?.etag;
  if (typeof etag !== 'string' || etag.trim().length === 0) {
    drift.push('version view resources.script.etag is missing or empty');
  }

  const handlers = script?.handlers;
  if (!Array.isArray(handlers) || !handlers.includes('fetch')) {
    drift.push(
      `version view resources.script.handlers must include "fetch" (found ${JSON.stringify(handlers ?? null)})`,
    );
  }

  const runtime = view.resources?.script_runtime;
  if (runtime?.compatibility_date !== snapshot.compatibility_date) {
    drift.push(
      `version view compatibility_date ${JSON.stringify(runtime?.compatibility_date ?? null)} does not match snapshot ${JSON.stringify(snapshot.compatibility_date)}`,
    );
  }

  const runtimeAssets = runtime?.assets;
  if (!runtimeAssets || typeof runtimeAssets !== 'object') {
    drift.push('version view resources.script_runtime.assets is missing');
  } else {
    if (runtimeAssets.not_found_handling !== snapshot.assets.not_found_handling) {
      drift.push(
        `version view assets.not_found_handling ${JSON.stringify(runtimeAssets.not_found_handling ?? null)} does not match snapshot ${JSON.stringify(snapshot.assets.not_found_handling)}`,
      );
    }
    if (
      snapshot.assets.html_handling !== undefined &&
      runtimeAssets.html_handling !== snapshot.assets.html_handling
    ) {
      drift.push(
        `version view assets.html_handling ${JSON.stringify(runtimeAssets.html_handling ?? null)} does not match snapshot ${JSON.stringify(snapshot.assets.html_handling)}`,
      );
    }
    if (Array.isArray(snapshot.assets.run_worker_first)) {
      const expectedRwf = snapshot.assets.run_worker_first;
      const actualRwf = runtimeAssets.raw_run_worker_first;
      const matches =
        Array.isArray(actualRwf) &&
        actualRwf.length === expectedRwf.length &&
        actualRwf.every((item, idx) => item === expectedRwf[idx]);
      if (!matches) {
        drift.push(
          `version view assets.raw_run_worker_first ${JSON.stringify(actualRwf ?? null)} does not match snapshot ${JSON.stringify(expectedRwf)}`,
        );
      }
    } else if (typeof snapshot.assets.run_worker_first === 'boolean') {
      const expectedRwf = snapshot.assets.run_worker_first;
      if (runtimeAssets.raw_run_worker_first !== undefined) {
        if (runtimeAssets.raw_run_worker_first !== expectedRwf) {
          drift.push(
            `version view assets.raw_run_worker_first ${JSON.stringify(runtimeAssets.raw_run_worker_first)} does not match snapshot ${JSON.stringify(expectedRwf)}`,
          );
        }
      } else if (typeof runtimeAssets.serve_directly === 'boolean') {
        if (runtimeAssets.serve_directly !== !expectedRwf) {
          drift.push(
            `version view assets.serve_directly ${JSON.stringify(runtimeAssets.serve_directly)} conflicts with snapshot run_worker_first=${JSON.stringify(expectedRwf)}`,
          );
        }
      } else {
        drift.push('version view assets.raw_run_worker_first / serve_directly is missing');
      }
    }
  }

  validateBindings(
    view.resources?.bindings,
    appSlug,
    appClass,
    environment,
    tagsNamespaceId,
    expectedSecretNames,
    drift,
  );

  if (drift.length > 0) {
    throw new Error(
      `P5 verification failed for version ${expectedVersionId}:\n  - ${drift.join('\n  - ')}`,
    );
  }

  return {
    versionId: expectedVersionId,
    scriptEtag: etag as string,
    handlers: [...(handlers as string[])],
    compatibilityDate: runtime?.compatibility_date as string,
  };
}

export async function writeReleaseReport(params: {
  workingDir: string;
  mode: 'upload' | 'deploy';
  environment: DeployEnv;
  appSlug: string;
  appClass: AppClass;
  snapshot: SnapshotConfig;
  snapshotSha256: string;
  entryPath: string;
  entrySha256: string;
  verified: VerifiedVersionSummary;
  previewUrl?: string | null;
  expectedSecretNames?: string[];
  now?: Date;
}): Promise<{ reportPath: string; report: ReleaseReport }> {
  const {
    workingDir,
    mode,
    environment,
    appSlug,
    appClass,
    snapshot,
    snapshotSha256,
    entryPath,
    entrySha256,
    verified,
    previewUrl = null,
    expectedSecretNames = [],
    now = new Date(),
  } = params;

  const entryBytes = statSync(entryPath).size;
  const report: ReleaseReport = {
    report_version: 1,
    kind: 'cloudflare-worker-release',
    mode,
    environment,
    app_slug: appSlug,
    app_class: appClass,
    worker_name: snapshot.name,
    version_id: verified.versionId,
    preview_url: previewUrl,
    recorded_at: now.toISOString(),
    entry: {
      name: ENTRY_FILENAME,
      sha256: entrySha256,
      bytes: entryBytes,
    },
    configuration: {
      snapshot_sha256: snapshotSha256,
      secrets_configured: [...expectedSecretNames].sort(),
      secrets_values_redacted: true,
      account_id_recorded: false,
      api_token_recorded: false,
      tags_namespace_id_recorded: false,
    },
    verification: {
      version_view_ok: true,
      script_etag: verified.scriptEtag,
      handlers: verified.handlers,
      compatibility_date: verified.compatibilityDate,
      bindings_verified: true,
    },
  };

  const releaseDir = path.resolve(workingDir, 'build', 'releases', environment);
  await mkdir(releaseDir, { recursive: true });
  const filename =
    mode === 'upload' ? `report-${verified.versionId}.json` : `deploy-${verified.versionId}.json`;
  const reportPath = path.join(releaseDir, filename);
  const tmpPath = `${reportPath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(report, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o644,
  });
  await rename(tmpPath, reportPath);

  return { reportPath, report };
}
