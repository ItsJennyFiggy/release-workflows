import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { validateContract } from './contract';
import { emitReleaseSnapshot, sha256File, verifySnapshotIntegrity } from './snapshot';
import type {
  DeployOptions,
  DeployResult,
  ExecResult,
  SnapshotConfig,
  WranglerExecutor,
  WranglerVersionView,
} from './types';
import { verifyVersionView, writeReleaseReport } from './verify';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LABELED_VERSION_ID_REGEX =
  /(?:Worker\s+)?Version\s+ID:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const GENERIC_UUID_REGEX = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i;
const PREVIEW_URL_REGEX = /(?:Version\s+)?Preview\s+URL:\s*(https:\/\/\S+)/i;

export function createDefaultWranglerExecutor(workingDir: string): WranglerExecutor {
  const localBin = path.join(path.resolve(workingDir), 'node_modules', '.bin', 'wrangler');
  const command = existsSync(localBin) ? localBin : 'wrangler';

  return (args, options) =>
    new Promise<ExecResult>((resolve, reject) => {
      execFile(
        command,
        args,
        {
          cwd: options.cwd,
          env: options.env ?? process.env,
          maxBuffer: 10 * 1024 * 1024,
        },
        (error, stdout, stderr) => {
          if (error) {
            const detail = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n');
            reject(
              new Error(
                `wrangler ${args.slice(0, 2).join(' ')} failed: ${detail || error.message}`,
              ),
            );
            return;
          }
          resolve({ stdout, stderr });
        },
      );
    });
}

export function parseSecretsJson(secretsJson: string | undefined): Record<string, string> {
  if (!secretsJson || secretsJson.trim().length === 0) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(secretsJson);
  } catch {
    throw new Error('secrets_json must be valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('secrets_json must be a JSON object mapping secret names to string values');
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (key.trim().length === 0) {
      throw new Error('secrets_json must not contain empty secret names');
    }
    if (typeof value !== 'string') {
      throw new Error(`secrets_json value for "${key}" must be a string`);
    }
    result[key] = value;
  }
  return result;
}

export function extractVersionId(output: string): string {
  const labeled = LABELED_VERSION_ID_REGEX.exec(output);
  if (labeled?.[1]) {
    return labeled[1].toLowerCase();
  }
  const fallback = GENERIC_UUID_REGEX.exec(output);
  if (fallback?.[1]) {
    return fallback[1].toLowerCase();
  }
  throw new Error('could not extract Worker Version ID from wrangler versions upload output');
}

export function extractPreviewUrl(output: string): string | undefined {
  const match = PREVIEW_URL_REGEX.exec(output);
  return match?.[1];
}

async function fetchAndVerifyVersionView(params: {
  execWrangler: WranglerExecutor;
  workingDir: string;
  versionId: string;
  snapshotPath: string;
  snapshot: SnapshotConfig;
  options: DeployOptions;
  expectedSecretNames: string[];
}) {
  const {
    execWrangler,
    workingDir,
    versionId,
    snapshotPath,
    snapshot,
    options,
    expectedSecretNames,
  } = params;
  const viewResult = await execWrangler(
    ['versions', 'view', versionId, '--config', snapshotPath, '--json'],
    { cwd: workingDir },
  );

  let viewPayload: WranglerVersionView;
  try {
    viewPayload = JSON.parse(viewResult.stdout) as WranglerVersionView;
  } catch (error) {
    throw new Error(
      `wrangler versions view ${versionId} --json returned invalid JSON: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return verifyVersionView({
    view: viewPayload,
    expectedVersionId: versionId,
    snapshot,
    appSlug: options.appSlug,
    appClass: options.appClass,
    environment: options.environment,
    tagsNamespaceId: options.tagsNamespaceId,
    expectedSecretNames,
  });
}

async function prepareTargetSnapshot(options: DeployOptions): Promise<{
  workingDir: string;
  secretsMap: Record<string, string>;
  expectedSecretNames: string[];
  entryPath: string;
  entrySha256: string;
  snapshotPath: string;
  snapshot: SnapshotConfig;
  snapshotSha256: string;
}> {
  const workingDir = path.resolve(options.workingDir);
  const secretsMap = parseSecretsJson(options.secretsJson);
  const expectedSecretNames = Object.keys(secretsMap);

  const validation = await validateContract({
    configPath: options.configPath,
    workingDir,
    appSlug: options.appSlug,
    appClass: options.appClass,
    environments: [options.environment],
    resolveEffectiveConfig: options.resolveEffectiveConfig,
  });

  const effective = validation.effectiveByEnv[options.environment];
  if (!effective) {
    throw new Error(`internal error: missing resolved config for ${options.environment}`);
  }

  const configDir = path.dirname(path.resolve(workingDir, options.configPath));
  const emitted = await emitReleaseSnapshot({
    workingDir,
    configDir,
    effective,
    appSlug: options.appSlug,
    appClass: options.appClass,
    environment: options.environment,
    tagsNamespaceId: options.tagsNamespaceId,
  });

  const verifiedSnapshot = await verifySnapshotIntegrity(emitted.snapshotPath);
  const entrySha256 = await sha256File(validation.entryPath);

  return {
    workingDir,
    secretsMap,
    expectedSecretNames,
    entryPath: validation.entryPath,
    entrySha256,
    snapshotPath: verifiedSnapshot.snapshotPath,
    snapshot: verifiedSnapshot.snapshot,
    snapshotSha256: verifiedSnapshot.sha256,
  };
}

async function executeUploadStage(
  options: DeployOptions,
  execWrangler: WranglerExecutor,
): Promise<{
  versionId: string;
  previewUrl?: string;
  reportPath: string;
  snapshotPath: string;
  snapshot: SnapshotConfig;
  snapshotSha256: string;
  entryPath: string;
  entrySha256: string;
  expectedSecretNames: string[];
}> {
  const {
    workingDir,
    secretsMap,
    expectedSecretNames,
    entryPath,
    entrySha256,
    snapshotPath,
    snapshot,
    snapshotSha256,
  } = await prepareTargetSnapshot(options);

  const uploadArgs = ['versions', 'upload', '--config', snapshotPath];
  if (options.versionTag && options.versionTag.trim().length > 0) {
    uploadArgs.push('--tag', options.versionTag.trim());
  }
  if (options.versionMessage && options.versionMessage.trim().length > 0) {
    uploadArgs.push('--message', options.versionMessage.trim());
  }

  let secretsTmpPath: string | null = null;
  let uploadResult: ExecResult;
  try {
    if (expectedSecretNames.length > 0) {
      const tempRoot = process.env.RUNNER_TEMP || os.tmpdir();
      secretsTmpPath = path.join(tempRoot, `cf-secrets-${process.pid}-${randomUUID()}.json`);
      await writeFile(secretsTmpPath, JSON.stringify(secretsMap), {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      uploadArgs.push('--secrets-file', secretsTmpPath);
    }

    uploadResult = await execWrangler(uploadArgs, { cwd: workingDir });
  } finally {
    if (secretsTmpPath !== null) {
      await rm(secretsTmpPath, { force: true });
    }
  }

  const afterEntrySha256 = await sha256File(entryPath);
  if (afterEntrySha256 !== entrySha256) {
    throw new Error('worker.mjs changed during upload; aborting release verification');
  }

  const combinedOutput = `${uploadResult.stdout}\n${uploadResult.stderr}`;
  const versionId = extractVersionId(combinedOutput);
  const previewUrl = extractPreviewUrl(combinedOutput);

  const verifiedView = await fetchAndVerifyVersionView({
    execWrangler,
    workingDir,
    versionId,
    snapshotPath,
    snapshot,
    options,
    expectedSecretNames,
  });

  const { reportPath } = await writeReleaseReport({
    workingDir,
    mode: 'upload',
    environment: options.environment,
    appSlug: options.appSlug,
    appClass: options.appClass,
    snapshot,
    snapshotSha256,
    entryPath,
    entrySha256,
    verified: verifiedView,
    previewUrl: previewUrl ?? null,
    expectedSecretNames,
  });

  return {
    versionId,
    previewUrl,
    reportPath,
    snapshotPath,
    snapshot,
    snapshotSha256,
    entryPath,
    entrySha256,
    expectedSecretNames,
  };
}

async function executePromoteStage(params: {
  options: DeployOptions;
  execWrangler: WranglerExecutor;
  versionId: string;
  snapshotPath: string;
  entryPath: string;
  entrySha256: string;
  expectedSecretNames: string[];
  previewUrl?: string;
}): Promise<{ reportPath: string; snapshotPath: string }> {
  const {
    options,
    execWrangler,
    versionId,
    snapshotPath,
    entryPath,
    entrySha256,
    expectedSecretNames,
    previewUrl,
  } = params;
  const workingDir = path.resolve(options.workingDir);
  const verifiedSnapshot = await verifySnapshotIntegrity(snapshotPath);

  const verifiedView = await fetchAndVerifyVersionView({
    execWrangler,
    workingDir,
    versionId,
    snapshotPath: verifiedSnapshot.snapshotPath,
    snapshot: verifiedSnapshot.snapshot,
    options,
    expectedSecretNames,
  });

  const deployArgs = [
    'versions',
    'deploy',
    `${versionId}@100%`,
    '--config',
    verifiedSnapshot.snapshotPath,
    '--yes',
  ];
  if (options.versionMessage && options.versionMessage.trim().length > 0) {
    deployArgs.push('--message', options.versionMessage.trim());
  }

  await execWrangler(deployArgs, { cwd: workingDir });

  const { reportPath } = await writeReleaseReport({
    workingDir,
    mode: 'deploy',
    environment: options.environment,
    appSlug: options.appSlug,
    appClass: options.appClass,
    snapshot: verifiedSnapshot.snapshot,
    snapshotSha256: verifiedSnapshot.sha256,
    entryPath,
    entrySha256,
    verified: verifiedView,
    previewUrl: previewUrl ?? null,
    expectedSecretNames,
  });

  return {
    reportPath,
    snapshotPath: verifiedSnapshot.snapshotPath,
  };
}

/**
 * Orchestrate Cloudflare Worker `guard`, `upload`, `promote`, and `deploy` modes.
 */
export async function runDeploy(options: DeployOptions): Promise<DeployResult> {
  const workingDir = path.resolve(options.workingDir);
  const execWrangler = options.execWrangler ?? createDefaultWranglerExecutor(workingDir);

  if (options.mode === 'guard') {
    await validateContract({
      configPath: options.configPath,
      workingDir,
      appSlug: options.appSlug,
      appClass: options.appClass,
      environments: ['preview', 'production'],
      resolveEffectiveConfig: options.resolveEffectiveConfig,
    });
    return {
      mode: 'guard',
      environment: options.environment,
    };
  }

  if (options.mode === 'upload') {
    const uploaded = await executeUploadStage(options, execWrangler);
    return {
      mode: 'upload',
      environment: options.environment,
      versionId: uploaded.versionId,
      previewUrl: uploaded.previewUrl,
      reportPath: uploaded.reportPath,
      snapshotPath: uploaded.snapshotPath,
    };
  }

  if (options.mode === 'promote') {
    const rawVersionId = options.versionId?.trim() ?? '';
    if (!UUID_PATTERN.test(rawVersionId)) {
      throw new Error('promote mode requires a valid 36-character UUID version_id');
    }
    const versionId = rawVersionId.toLowerCase();
    const prepared = await prepareTargetSnapshot(options);

    const promoted = await executePromoteStage({
      options,
      execWrangler,
      versionId,
      snapshotPath: prepared.snapshotPath,
      entryPath: prepared.entryPath,
      entrySha256: prepared.entrySha256,
      expectedSecretNames: prepared.expectedSecretNames,
    });

    return {
      mode: 'promote',
      environment: options.environment,
      versionId,
      reportPath: promoted.reportPath,
      snapshotPath: promoted.snapshotPath,
    };
  }

  // deploy mode: upload -> verify -> promote using exact versionId & existing snapshot
  const uploaded = await executeUploadStage(options, execWrangler);
  const promoted = await executePromoteStage({
    options,
    execWrangler,
    versionId: uploaded.versionId,
    snapshotPath: uploaded.snapshotPath,
    entryPath: uploaded.entryPath,
    entrySha256: uploaded.entrySha256,
    expectedSecretNames: uploaded.expectedSecretNames,
    previewUrl: uploaded.previewUrl,
  });

  return {
    mode: 'deploy',
    environment: options.environment,
    versionId: uploaded.versionId,
    previewUrl: uploaded.previewUrl,
    reportPath: promoted.reportPath,
    snapshotPath: promoted.snapshotPath,
  };
}
