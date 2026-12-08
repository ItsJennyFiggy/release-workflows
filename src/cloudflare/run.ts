import path from 'node:path';
import * as core from '@actions/core';
import { runDeploy } from './runner';
import type { AppClass, DeployEnv, DeployMode } from './types';

const VALID_MODES = new Set<DeployMode>(['guard', 'deploy', 'upload', 'promote']);
const VALID_ENVS = new Set<DeployEnv>(['preview', 'production']);
const VALID_APP_CLASSES = new Set<AppClass>(['worker_backend', 'static_site']);

function maskSecretValue(value: string): void {
  if (value.length === 0) {
    return;
  }
  core.setSecret(value);
  for (const line of value.split(/\r?\n/)) {
    if (line.length > 0) {
      core.setSecret(line);
    }
  }
}

function maskSecretsJson(secretsJson: string): void {
  if (secretsJson.trim().length === 0) {
    return;
  }
  core.setSecret(secretsJson);
  try {
    const parsed = JSON.parse(secretsJson) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      for (const value of Object.values(parsed)) {
        if (typeof value === 'string') {
          maskSecretValue(value);
        }
      }
    }
  } catch {
    // Raw string is already masked; runDeploy will surface the JSON parse error.
  }
}

export async function run(): Promise<void> {
  try {
    const rawMode = (core.getInput('mode') || 'deploy').trim();
    if (!VALID_MODES.has(rawMode as DeployMode)) {
      throw new Error(`invalid mode "${rawMode}": expected guard, deploy, upload, or promote`);
    }
    const mode = rawMode as DeployMode;

    const rawEnv = core.getInput('environment', { required: true }).trim();
    if (!VALID_ENVS.has(rawEnv as DeployEnv)) {
      throw new Error(`invalid environment "${rawEnv}": expected preview or production`);
    }
    const environment = rawEnv as DeployEnv;

    const appSlug = core.getInput('app_slug', { required: true }).trim();

    const rawAppClass = core.getInput('app_class', { required: true }).trim();
    if (!VALID_APP_CLASSES.has(rawAppClass as AppClass)) {
      throw new Error(`invalid app_class "${rawAppClass}": expected worker_backend or static_site`);
    }
    const appClass = rawAppClass as AppClass;

    const configPath = (core.getInput('config_path') || 'wrangler.json').trim();
    const tagsNamespaceId = core.getInput('tags_namespace_id').trim();
    const secretsJson = core.getInput('secrets_json');
    const versionId = core.getInput('version_id').trim();
    const versionTag = core.getInput('version_tag').trim();
    const versionMessage = core.getInput('version_message').trim();
    const workingDirectory = (core.getInput('working_directory') || '.').trim();

    if (tagsNamespaceId.length > 0) {
      maskSecretValue(tagsNamespaceId);
    }
    if (secretsJson.trim().length > 0) {
      maskSecretsJson(secretsJson);
    }

    const workingDir = path.resolve(process.cwd(), workingDirectory);

    const result = await runDeploy({
      mode,
      environment,
      appSlug,
      appClass,
      configPath,
      workingDir,
      tagsNamespaceId: tagsNamespaceId || undefined,
      secretsJson: secretsJson.trim().length > 0 ? secretsJson : undefined,
      versionId: versionId || undefined,
      versionTag: versionTag || undefined,
      versionMessage: versionMessage || undefined,
    });

    core.setOutput('version_id', result.versionId ?? '');
    core.setOutput('preview_url', result.previewUrl ?? '');
    core.setOutput('report_path', result.reportPath ?? '');

    core.info(
      `Cloudflare ${result.mode} (${result.environment}) completed` +
        (result.versionId ? ` for version ${result.versionId}` : ''),
    );
  } catch (error) {
    if (error instanceof Error) {
      core.setFailed(error.message);
    } else {
      core.setFailed(String(error));
    }
  }
}
