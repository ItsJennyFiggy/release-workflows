import path from 'node:path';
import * as core from '@actions/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from '../../src/cloudflare/run';
import { runDeploy } from '../../src/cloudflare/runner';

vi.mock('@actions/core');
vi.mock('../../src/cloudflare/runner', () => ({
  runDeploy: vi.fn(),
}));

const VERSION_UUID = '2180c345-9be5-42d8-bac7-8f03010605fd';
const TAGS_KV_ID = '71d94595c80547b8a63712de8c4a12b4';

function setInputs(inputs: Record<string, string>) {
  vi.mocked(core.getInput).mockImplementation((name: string) => inputs[name] ?? '');
}

describe('cloudflare action run()', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('masks tags_namespace_id and secrets_json values, runs deploy, and sets outputs', async () => {
    setInputs({
      mode: 'deploy',
      environment: 'production',
      app_slug: 'nfc',
      app_class: 'worker_backend',
      config_path: 'wrangler.json',
      tags_namespace_id: TAGS_KV_ID,
      secrets_json: '{"TOKEN_A":"alpha","TOKEN_B":"line1\\nline2"}',
      version_tag: 'v1.2.3',
      version_message: 'deploy msg',
      working_directory: 'apps/nfc',
    });

    vi.mocked(runDeploy).mockResolvedValue({
      mode: 'deploy',
      environment: 'production',
      versionId: VERSION_UUID,
      previewUrl: 'https://preview.workers.dev',
      reportPath: '/tmp/deploy.json',
    });

    await run();

    expect(core.setSecret).toHaveBeenCalledWith(TAGS_KV_ID);
    expect(core.setSecret).toHaveBeenCalledWith('alpha');
    expect(core.setSecret).toHaveBeenCalledWith('line1\nline2');
    expect(core.setSecret).toHaveBeenCalledWith('line1');
    expect(core.setSecret).toHaveBeenCalledWith('line2');

    expect(runDeploy).toHaveBeenCalledWith({
      mode: 'deploy',
      environment: 'production',
      appSlug: 'nfc',
      appClass: 'worker_backend',
      configPath: 'wrangler.json',
      workingDir: path.resolve(process.cwd(), 'apps/nfc'),
      tagsNamespaceId: TAGS_KV_ID,
      secretsJson: '{"TOKEN_A":"alpha","TOKEN_B":"line1\\nline2"}',
      versionId: undefined,
      versionTag: 'v1.2.3',
      versionMessage: 'deploy msg',
    });

    expect(core.setOutput).toHaveBeenCalledWith('version_id', VERSION_UUID);
    expect(core.setOutput).toHaveBeenCalledWith('preview_url', 'https://preview.workers.dev');
    expect(core.setOutput).toHaveBeenCalledWith('report_path', '/tmp/deploy.json');
    expect(core.setFailed).not.toHaveBeenCalled();
  });

  it('handles guard mode with empty optional outputs', async () => {
    setInputs({
      mode: 'guard',
      environment: 'preview',
      app_slug: 'blog',
      app_class: 'static_site',
    });

    vi.mocked(runDeploy).mockResolvedValue({
      mode: 'guard',
      environment: 'preview',
    });

    await run();

    expect(core.setSecret).not.toHaveBeenCalled();
    expect(core.setOutput).toHaveBeenCalledWith('version_id', '');
    expect(core.setOutput).toHaveBeenCalledWith('preview_url', '');
    expect(core.setOutput).toHaveBeenCalledWith('report_path', '');
  });

  it('calls core.setFailed on invalid mode, environment, app_class, or non-Error throw', async () => {
    setInputs({
      mode: 'invalid',
      environment: 'preview',
      app_slug: 'nfc',
      app_class: 'worker_backend',
    });
    await run();
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/invalid mode/));

    vi.clearAllMocks();
    setInputs({
      mode: 'deploy',
      environment: 'staging',
      app_slug: 'nfc',
      app_class: 'worker_backend',
    });
    await run();
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/invalid environment/));

    vi.clearAllMocks();
    setInputs({
      mode: 'deploy',
      environment: 'preview',
      app_slug: 'nfc',
      app_class: 'unknown_class',
    });
    await run();
    expect(core.setFailed).toHaveBeenCalledWith(expect.stringMatching(/invalid app_class/));

    vi.clearAllMocks();
    setInputs({
      mode: 'deploy',
      environment: 'preview',
      app_slug: 'nfc',
      app_class: 'worker_backend',
      secrets_json: '{bad-json',
    });
    vi.mocked(runDeploy).mockRejectedValue('string failure');
    await run();
    expect(core.setSecret).toHaveBeenCalledWith('{bad-json');
    expect(core.setFailed).toHaveBeenCalledWith('string failure');
  });
});
