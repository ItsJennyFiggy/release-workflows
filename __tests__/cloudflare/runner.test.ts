import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLACEHOLDER_KV_NAMESPACE_ID } from '../../src/cloudflare/contract';
import {
  createDefaultWranglerExecutor,
  extractPreviewUrl,
  extractVersionId,
  parseSecretsJson,
  runDeploy,
} from '../../src/cloudflare/runner';
import type { EffectiveWranglerConfig, WranglerExecutor } from '../../src/cloudflare/types';

const tempDirs: string[] = [];
const VERSION_UUID = '2180c345-9be5-42d8-bac7-8f03010605fd';
const TAGS_KV_ID = '71d94595c80547b8a63712de8c4a12b4';

function setupRepo(appSlug = 'nfc'): { dir: string; runnerTemp: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cf-runner-test-'));
  const runnerTemp = mkdtempSync(path.join(os.tmpdir(), 'cf-runner-tmp-'));
  tempDirs.push(dir, runnerTemp);

  mkdirSync(path.join(dir, 'static'), { recursive: true });
  writeFileSync(
    path.join(dir, 'worker.mjs'),
    'export default { async fetch(req, env) { return env.ASSETS.fetch(req); } };\n',
    'utf8',
  );
  writeFileSync(
    path.join(dir, 'wrangler.json'),
    JSON.stringify(
      {
        name: `${appSlug}-preview`,
        main: 'worker.mjs',
        no_bundle: true,
        find_additional_modules: false,
        compatibility_date: '2026-11-01',
        workers_dev: true,
        preview_urls: true,
        assets: {
          binding: 'ASSETS',
          directory: 'static',
          html_handling: 'none',
          not_found_handling: 'none',
          run_worker_first: ['/api/*', '/trigger'],
        },
        kv_namespaces: [{ binding: 'TAGS', id: PLACEHOLDER_KV_NAMESPACE_ID }],
        env: {
          production: {
            name: `${appSlug}-production`,
            main: 'worker.mjs',
            workers_dev: false,
            preview_urls: true,
            assets: {
              binding: 'ASSETS',
              directory: 'static',
              html_handling: 'none',
              not_found_handling: 'none',
              run_worker_first: ['/api/*', '/trigger'],
            },
            kv_namespaces: [{ binding: 'TAGS', id: PLACEHOLDER_KV_NAMESPACE_ID }],
          },
        },
      },
      null,
      2,
    ),
    'utf8',
  );

  return { dir, runnerTemp };
}

function buildEffectiveResolver(dir: string) {
  return async (_cfg: string, env: 'preview' | 'production'): Promise<EffectiveWranglerConfig> => ({
    name: `nfc-${env}`,
    main: path.join(dir, 'worker.mjs'),
    no_bundle: true,
    find_additional_modules: false,
    compatibility_date: '2026-11-01',
    workers_dev: env === 'preview',
    preview_urls: true,
    assets: {
      binding: 'ASSETS',
      directory: 'static',
      html_handling: 'none',
      not_found_handling: 'none',
      run_worker_first: ['/api/*', '/trigger'],
    },
    kv_namespaces: [{ binding: 'TAGS', id: PLACEHOLDER_KV_NAMESPACE_ID }],
  });
}

function buildValidVersionViewJson() {
  return JSON.stringify({
    id: VERSION_UUID,
    resources: {
      script: {
        etag: 'abc123etag',
        handlers: ['fetch'],
      },
      script_runtime: {
        compatibility_date: '2026-11-01',
        assets: {
          html_handling: 'none',
          not_found_handling: 'none',
          raw_run_worker_first: ['/api/*', '/trigger'],
        },
      },
      bindings: [
        { name: 'ASSETS', type: 'assets' },
        { name: 'TAGS', type: 'kv_namespace', namespace_id: TAGS_KV_ID },
        { name: 'TODOIST_API_TOKEN', type: 'secret_text' },
      ],
    },
  });
}

afterEach(() => {
  delete process.env.RUNNER_TEMP;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('runner helpers', () => {
  it('parses valid secrets_json and rejects invalid inputs without leaking secret fragments', () => {
    expect(parseSecretsJson(undefined)).toEqual({});
    expect(parseSecretsJson('   ')).toEqual({});
    expect(parseSecretsJson('{"A":"one","B":"two"}')).toEqual({ A: 'one', B: 'two' });
    expect(() => parseSecretsJson('{"SECRET":"super-secret-leak')).toThrow(
      /^secrets_json must be valid JSON$/,
    );
    expect(() => parseSecretsJson('["a"]')).toThrow(/must be a JSON object/);
    expect(() => parseSecretsJson('{"": "x"}')).toThrow(/empty secret names/);
    expect(() => parseSecretsJson('{"A": 123}')).toThrow(/must be a string/);
  });

  it('extracts version ID and preview URL from wrangler output', () => {
    const output = [
      `Worker Version ID: ${VERSION_UUID.toUpperCase()}`,
      'Version Preview URL: https://2180c345-nfc-preview.example.workers.dev',
    ].join('\n');
    expect(extractVersionId(output)).toBe(VERSION_UUID);
    expect(extractPreviewUrl(output)).toBe('https://2180c345-nfc-preview.example.workers.dev');

    expect(extractVersionId(`Version ID: ${VERSION_UUID}`)).toBe(VERSION_UUID);
    expect(extractVersionId(`Uploaded ${VERSION_UUID}`)).toBe(VERSION_UUID);
    expect(extractPreviewUrl('no url here')).toBeUndefined();
    expect(() => extractVersionId('no uuid here')).toThrow(/could not extract Worker Version ID/);
  });
});

describe('runDeploy', () => {
  it('runs guard mode for both environments without invoking Wrangler CLI', async () => {
    const { dir } = setupRepo();
    const execWrangler = vi.fn<WranglerExecutor>();

    const result = await runDeploy({
      mode: 'guard',
      environment: 'preview',
      appSlug: 'nfc',
      appClass: 'worker_backend',
      configPath: 'wrangler.json',
      workingDir: dir,
      resolveEffectiveConfig: buildEffectiveResolver(dir),
      execWrangler,
    });

    expect(result).toEqual({ mode: 'guard', environment: 'preview' });
    expect(execWrangler).not.toHaveBeenCalled();
  });

  it('upload mode creates 0o600 --secrets-file in RUNNER_TEMP, deletes it after upload, verifies P5, and writes report', async () => {
    const { dir, runnerTemp } = setupRepo();
    process.env.RUNNER_TEMP = runnerTemp;

    let observedMode: number | null = null;
    let observedSecretsContent = '';
    let observedSecretsFilePath = '';

    const execWrangler = vi.fn<WranglerExecutor>(async (args) => {
      if (args[0] === 'versions' && args[1] === 'upload') {
        const idx = args.indexOf('--secrets-file');
        expect(idx).toBeGreaterThan(-1);
        observedSecretsFilePath = args[idx + 1];
        observedMode = statSync(observedSecretsFilePath).mode & 0o777;
        observedSecretsContent = readFileSync(observedSecretsFilePath, 'utf8');
        return {
          stdout: `Worker Version ID: ${VERSION_UUID}\nVersion Preview URL: https://preview.workers.dev\n`,
          stderr: '',
        };
      }
      if (args[0] === 'versions' && args[1] === 'view') {
        return { stdout: buildValidVersionViewJson(), stderr: '' };
      }
      throw new Error(`unexpected wrangler args: ${args.join(' ')}`);
    });

    const result = await runDeploy({
      mode: 'upload',
      environment: 'preview',
      appSlug: 'nfc',
      appClass: 'worker_backend',
      configPath: 'wrangler.json',
      workingDir: dir,
      tagsNamespaceId: TAGS_KV_ID,
      secretsJson: '{"TODOIST_API_TOKEN":"super-secret-value"}',
      versionTag: 'v1.0.0',
      versionMessage: 'release 1',
      resolveEffectiveConfig: buildEffectiveResolver(dir),
      execWrangler,
    });

    expect(observedMode).toBe(0o600);
    expect(observedSecretsContent).toBe('{"TODOIST_API_TOKEN":"super-secret-value"}');
    expect(observedSecretsFilePath.startsWith(runnerTemp)).toBe(true);
    expect(existsSync(observedSecretsFilePath)).toBe(false);
    expect(readdirSync(runnerTemp)).toEqual([]);

    expect(result.versionId).toBe(VERSION_UUID);
    expect(result.previewUrl).toBe('https://preview.workers.dev');
    const reportPath = result.reportPath ?? '';
    expect(reportPath).toBe(
      path.join(dir, 'build', 'releases', 'preview', `report-${VERSION_UUID}.json`),
    );
    expect(existsSync(reportPath)).toBe(true);
  });

  it('deletes 0o600 --secrets-file in finally even when wrangler versions upload fails', async () => {
    const { dir, runnerTemp } = setupRepo();
    process.env.RUNNER_TEMP = runnerTemp;

    let secretsPath = '';
    const execWrangler = vi.fn<WranglerExecutor>(async (args) => {
      const idx = args.indexOf('--secrets-file');
      secretsPath = args[idx + 1];
      throw new Error('wrangler upload network error');
    });

    await expect(
      runDeploy({
        mode: 'upload',
        environment: 'preview',
        appSlug: 'nfc',
        appClass: 'worker_backend',
        configPath: 'wrangler.json',
        workingDir: dir,
        tagsNamespaceId: TAGS_KV_ID,
        secretsJson: '{"TODOIST_API_TOKEN":"secret"}',
        resolveEffectiveConfig: buildEffectiveResolver(dir),
        execWrangler,
      }),
    ).rejects.toThrow(/wrangler upload network error/);

    expect(secretsPath).not.toBe('');
    expect(existsSync(secretsPath)).toBe(false);
    expect(readdirSync(runnerTemp)).toEqual([]);
  });

  it('aborts upload if worker.mjs changes during wrangler versions upload', async () => {
    const { dir } = setupRepo();
    const execWrangler = vi.fn<WranglerExecutor>(async (args) => {
      if (args[1] === 'upload') {
        writeFileSync(path.join(dir, 'worker.mjs'), 'export default { fetch() {} }; // mutated\n');
        return { stdout: `Worker Version ID: ${VERSION_UUID}\n`, stderr: '' };
      }
      return { stdout: buildValidVersionViewJson(), stderr: '' };
    });

    await expect(
      runDeploy({
        mode: 'upload',
        environment: 'preview',
        appSlug: 'nfc',
        appClass: 'worker_backend',
        configPath: 'wrangler.json',
        workingDir: dir,
        tagsNamespaceId: TAGS_KV_ID,
        resolveEffectiveConfig: buildEffectiveResolver(dir),
        execWrangler,
      }),
    ).rejects.toThrow(/worker\.mjs changed during upload/);
  });

  it('promote mode verifies P5 BEFORE deploying and refuses to deploy if view verification fails', async () => {
    const { dir } = setupRepo();
    const calls: string[][] = [];

    const badViewExec = vi.fn<WranglerExecutor>(async (args) => {
      calls.push(args);
      if (args[1] === 'view') {
        return {
          stdout: JSON.stringify({ id: VERSION_UUID, resources: { script: { etag: '' } } }),
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    });

    await expect(
      runDeploy({
        mode: 'promote',
        environment: 'production',
        appSlug: 'nfc',
        appClass: 'worker_backend',
        configPath: 'wrangler.json',
        workingDir: dir,
        tagsNamespaceId: TAGS_KV_ID,
        versionId: VERSION_UUID,
        resolveEffectiveConfig: buildEffectiveResolver(dir),
        execWrangler: badViewExec,
      }),
    ).rejects.toThrow(/P5 verification failed/);

    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 2)).toEqual(['versions', 'view']);
  });

  it('promote mode rejects missing/invalid version_id and succeeds with valid view', async () => {
    const { dir } = setupRepo();

    await expect(
      runDeploy({
        mode: 'promote',
        environment: 'production',
        appSlug: 'nfc',
        appClass: 'worker_backend',
        configPath: 'wrangler.json',
        workingDir: dir,
        versionId: 'not-a-uuid',
      }),
    ).rejects.toThrow(/valid 36-character UUID/);

    const calls: string[][] = [];
    const execWrangler = vi.fn<WranglerExecutor>(async (args) => {
      calls.push(args);
      if (args[1] === 'view') {
        return { stdout: buildValidVersionViewJson(), stderr: '' };
      }
      if (args[1] === 'deploy') {
        return { stdout: 'Deployed', stderr: '' };
      }
      throw new Error('unexpected');
    });

    const result = await runDeploy({
      mode: 'promote',
      environment: 'production',
      appSlug: 'nfc',
      appClass: 'worker_backend',
      configPath: 'wrangler.json',
      workingDir: dir,
      tagsNamespaceId: TAGS_KV_ID,
      secretsJson: '{"TODOIST_API_TOKEN":"secret"}',
      versionId: VERSION_UUID,
      versionMessage: 'promote release',
      resolveEffectiveConfig: buildEffectiveResolver(dir),
      execWrangler,
    });

    expect(calls.map((c) => c[1])).toEqual(['view', 'deploy']);
    expect(calls[1]).toContain(`${VERSION_UUID}@100%`);
    expect(calls[1]).toContain('--yes');
    expect(result.reportPath).toBe(
      path.join(dir, 'build', 'releases', 'production', `deploy-${VERSION_UUID}.json`),
    );
  });

  it('deploy mode executes upload -> verify -> promote using exact versionId and snapshot', async () => {
    const { dir } = setupRepo();
    const calls: string[][] = [];

    const execWrangler = vi.fn<WranglerExecutor>(async (args) => {
      calls.push(args);
      if (args[1] === 'upload') {
        return {
          stdout: `Worker Version ID: ${VERSION_UUID}\nPreview URL: https://prev.workers.dev\n`,
          stderr: '',
        };
      }
      if (args[1] === 'view') {
        return { stdout: buildValidVersionViewJson(), stderr: '' };
      }
      if (args[1] === 'deploy') {
        return { stdout: 'Deployed', stderr: '' };
      }
      throw new Error('unexpected');
    });

    const result = await runDeploy({
      mode: 'deploy',
      environment: 'production',
      appSlug: 'nfc',
      appClass: 'worker_backend',
      configPath: 'wrangler.json',
      workingDir: dir,
      tagsNamespaceId: TAGS_KV_ID,
      secretsJson: '{"TODOIST_API_TOKEN":"secret"}',
      resolveEffectiveConfig: buildEffectiveResolver(dir),
      execWrangler,
    });

    expect(calls.map((c) => c[1])).toEqual(['upload', 'view', 'view', 'deploy']);
    expect(result.mode).toBe('deploy');
    expect(result.versionId).toBe(VERSION_UUID);
    expect(result.previewUrl).toBe('https://prev.workers.dev');
    expect(
      existsSync(path.join(dir, 'build', 'releases', 'production', `report-${VERSION_UUID}.json`)),
    ).toBe(true);
    expect(
      existsSync(path.join(dir, 'build', 'releases', 'production', `deploy-${VERSION_UUID}.json`)),
    ).toBe(true);
  });

  it('createDefaultWranglerExecutor invokes local node_modules/.bin/wrangler via execFile', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cf-exec-test-'));
    tempDirs.push(dir);
    const binDir = path.join(dir, 'node_modules', '.bin');
    mkdirSync(binDir, { recursive: true });
    const fakeBin = path.join(binDir, 'wrangler');
    writeFileSync(
      fakeBin,
      '#!/usr/bin/env node\nconsole.log(JSON.stringify(process.argv.slice(2)));\n',
      { mode: 0o755 },
    );

    const exec = createDefaultWranglerExecutor(dir);
    const res = await exec(['versions', 'view', VERSION_UUID], { cwd: dir });
    expect(JSON.parse(res.stdout)).toEqual(['versions', 'view', VERSION_UUID]);

    writeFileSync(fakeBin, '#!/usr/bin/env node\nconsole.error("boom"); process.exit(2);\n', {
      mode: 0o755,
    });
    await expect(exec(['versions', 'deploy'], { cwd: dir })).rejects.toThrow(
      /wrangler versions deploy failed: boom/,
    );
  });
});
