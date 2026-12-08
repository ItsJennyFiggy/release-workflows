import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  defaultEffectiveConfigResolver,
  findModuleLoadingConstructs,
  isValidIsoDate,
  PLACEHOLDER_KV_NAMESPACE_ID,
  validateContract,
  validateEffectiveConfig,
  validateRawConfig,
  verifyEntryModuleImportFree,
} from '../../src/cloudflare/contract';
import type { EffectiveWranglerConfig } from '../../src/cloudflare/types';

const tempDirs: string[] = [];

function makeWorkspace(options?: {
  workerCode?: string;
  assetsDir?: string;
  wranglerConfig?: unknown;
}): { dir: string; configPath: string; entryPath: string } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cf-contract-test-'));
  tempDirs.push(dir);
  const assetsDir = options?.assetsDir ?? 'static';
  if (assetsDir) {
    mkdirSync(path.join(dir, assetsDir), { recursive: true });
  }
  const entryPath = path.join(dir, 'worker.mjs');
  if (options?.workerCode !== undefined) {
    writeFileSync(entryPath, options.workerCode, 'utf8');
  } else {
    writeFileSync(
      entryPath,
      'export default { async fetch(request, env) { return env.ASSETS.fetch(request); } };\n',
      'utf8',
    );
  }
  const configPath = path.join(dir, 'wrangler.json');
  if (options?.wranglerConfig !== undefined) {
    writeFileSync(configPath, JSON.stringify(options.wranglerConfig, null, 2), 'utf8');
  }
  return { dir, configPath, entryPath };
}

function validWorkerBackendRaw(appSlug = 'nfc') {
  return {
    $schema: 'node_modules/wrangler/config-schema.json',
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
  };
}

function validStaticSiteRaw(appSlug = 'blog') {
  return {
    name: `${appSlug}-preview`,
    main: 'worker.mjs',
    no_bundle: true,
    find_additional_modules: false,
    compatibility_date: '2026-11-01',
    workers_dev: true,
    preview_urls: true,
    observability: { enabled: false },
    assets: {
      binding: 'ASSETS',
      directory: 'static',
      not_found_handling: 'none',
      run_worker_first: false,
    },
    r2_buckets: [{ binding: 'MEDIA_BUCKET', bucket_name: `${appSlug}-preview-media` }],
    env: {
      production: {
        name: `${appSlug}-production`,
        main: 'worker.mjs',
        workers_dev: false,
        preview_urls: true,
        observability: { enabled: false },
        assets: {
          binding: 'ASSETS',
          directory: 'static',
          not_found_handling: 'none',
          run_worker_first: false,
        },
        r2_buckets: [{ binding: 'MEDIA_BUCKET', bucket_name: `${appSlug}-production-media` }],
      },
    },
  };
}

function validEffectiveWorkerBackend(
  dir: string,
  env: 'preview' | 'production' = 'preview',
): EffectiveWranglerConfig {
  return {
    configPath: path.join(dir, 'wrangler.json'),
    userConfigPath: path.join(dir, 'wrangler.json'),
    topLevelName: 'nfc-preview',
    definedEnvironments: ['production'],
    targetEnvironment: env === 'production' ? 'production' : undefined,
    name: `nfc-${env}`,
    main: path.join(dir, 'worker.mjs'),
    no_bundle: true,
    find_additional_modules: false,
    compatibility_date: '2026-11-01',
    compatibility_flags: [],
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
    r2_buckets: [],
    d1_databases: [],
    durable_objects: { bindings: [] },
    queues: { producers: [], consumers: [] },
    logfwdr: { bindings: [] },
    services: [],
    triggers: {},
    vars: {},
    workflows: [],
    build: { watch_dir: './src' },
    dev: { ip: 'localhost' },
    python_modules: { exclude: ['**/*.pyc'] },
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('isValidIsoDate', () => {
  it('accepts valid YYYY-MM-DD dates and rejects invalid calendar dates', () => {
    expect(isValidIsoDate('2026-11-01')).toBe(true);
    expect(isValidIsoDate('2026-02-30')).toBe(false);
    expect(isValidIsoDate('2026-13-01')).toBe(false);
    expect(isValidIsoDate('26-11-01')).toBe(false);
    expect(isValidIsoDate(20261101)).toBe(false);
  });
});

describe('validateRawConfig', () => {
  it('passes valid worker_backend and static_site configs', () => {
    const { dir } = makeWorkspace();
    expect(validateRawConfig(validWorkerBackendRaw(), 'nfc', 'worker_backend', dir)).toEqual([]);
    expect(validateRawConfig(validStaticSiteRaw(), 'blog', 'static_site', dir)).toEqual([]);
  });

  it('rejects invalid app_slug and non-object configs', () => {
    const { dir } = makeWorkspace();
    expect(validateRawConfig({}, 'Bad_Slug', 'worker_backend', dir)[0]).toMatch(/invalid app_slug/);
    expect(validateRawConfig(['not-an-object'], 'nfc', 'worker_backend', dir)).toEqual([
      'wrangler.json must be a JSON object',
    ]);
  });

  it('rejects real 32-hex KV namespace IDs in committed config', () => {
    const { dir } = makeWorkspace();
    const raw = validWorkerBackendRaw();
    raw.kv_namespaces[0].id = '71d94595c80547b8a63712de8c4a12b4';
    const drift = validateRawConfig(raw, 'nfc', 'worker_backend', dir);
    expect(drift).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/placeholder 00000000000000000000000000000000/),
      ]),
    );
  });

  it('rejects forbidden top-level and env.production keys', () => {
    const { dir } = makeWorkspace();
    const raw = {
      ...validWorkerBackendRaw(),
      routes: ['example.com/*'],
      account_id: 'abc',
      vars: { FOO: 'bar' },
      build: { command: 'npm run build' },
      compatibility_flags: ['nodejs_compat'],
    };
    raw.env.production = {
      ...raw.env.production,
      route: 'example.com/*',
      d1_databases: [],
    } as typeof raw.env.production;

    const drift = validateRawConfig(raw, 'nfc', 'worker_backend', dir);
    expect(drift.join('\n')).toMatch(/forbidden or undeclared top-level key "routes"/);
    expect(drift.join('\n')).toMatch(/forbidden or undeclared top-level key "account_id"/);
    expect(drift.join('\n')).toMatch(/forbidden or undeclared top-level key "vars"/);
    expect(drift.join('\n')).toMatch(/forbidden or undeclared top-level key "build"/);
    expect(drift.join('\n')).toMatch(/forbidden or undeclared key "env\.production\.route"/);
  });

  it('rejects missing env.production, extra environments, and mismatched fields', () => {
    const { dir } = makeWorkspace();
    const rawNoProd = validWorkerBackendRaw();
    delete (rawNoProd as { env?: unknown }).env;
    expect(validateRawConfig(rawNoProd, 'nfc', 'worker_backend', dir)).toContain(
      'env.production must be declared',
    );

    const rawExtraEnv = validWorkerBackendRaw();
    (rawExtraEnv.env as Record<string, unknown>).staging = {};
    expect(validateRawConfig(rawExtraEnv, 'nfc', 'worker_backend', dir).join('\n')).toMatch(
      /unexpected environment "env\.staging"/,
    );

    const badFields = validWorkerBackendRaw();
    badFields.name = 'wrong-name';
    badFields.main = 'index.js';
    badFields.no_bundle = false;
    badFields.find_additional_modules = true;
    badFields.compatibility_date = '2026-02-30';
    badFields.workers_dev = false;
    badFields.preview_urls = false;
    badFields.assets.directory = 'missing-dir';
    badFields.assets.not_found_handling = 'single-page-application' as 'none';
    badFields.assets.html_handling = 'invalid' as 'none';
    badFields.assets.run_worker_first = [''] as string[];
    (badFields as Record<string, unknown>).observability = { enabled: true };
    (badFields as Record<string, unknown>).r2_buckets = [{ binding: 'X', bucket_name: 'y' }];

    const drift = validateRawConfig(badFields, 'nfc', 'worker_backend', dir).join('\n');
    expect(drift).toMatch(/name must be "nfc-preview"/);
    expect(drift).toMatch(/main must be "worker\.mjs"/);
    expect(drift).toMatch(/no_bundle must be true/);
    expect(drift).toMatch(/find_additional_modules must be false/);
    expect(drift).toMatch(/compatibility_date must be a valid YYYY-MM-DD/);
    expect(drift).toMatch(/workers_dev must be true for preview/);
    expect(drift).toMatch(/preview_urls must be true/);
    expect(drift).toMatch(/does not exist on disk/);
    expect(drift).toMatch(/not_found_handling must be "none"/);
    expect(drift).toMatch(/html_handling must be one of/);
    expect(drift).toMatch(/run_worker_first must be a boolean or an array/);
    expect(drift).toMatch(/observability, when present, must be exactly \{ enabled: false \}/);
    expect(drift).toMatch(/r2_buckets must be absent or empty/);
  });

  it('validates static_site R2 bucket contract and rejects KV bindings', () => {
    const { dir } = makeWorkspace();
    const raw = validStaticSiteRaw('blog');
    raw.r2_buckets[0].bucket_name = 'wrong-bucket';
    (raw as Record<string, unknown>).kv_namespaces = [
      { binding: 'TAGS', id: PLACEHOLDER_KV_NAMESPACE_ID },
    ];

    const drift = validateRawConfig(raw, 'blog', 'static_site', dir).join('\n');
    expect(drift).toMatch(/kv_namespaces must be absent or empty for static_site/);
    expect(drift).toMatch(/bucket_name must be "blog-preview-media"/);
  });
});

describe('validateEffectiveConfig', () => {
  it('accepts Wrangler resolved defaults with no forbidden values', () => {
    const { dir } = makeWorkspace();
    const effective = validEffectiveWorkerBackend(dir, 'production');
    expect(validateEffectiveConfig(effective, 'nfc', 'worker_backend', 'production', dir)).toEqual(
      [],
    );
  });

  it('rejects forbidden keys and non-empty resource families in resolved config', () => {
    const { dir } = makeWorkspace();
    const effective = {
      ...validEffectiveWorkerBackend(dir, 'preview'),
      routes: ['nfc.example.com/*'],
      account_id: 'secret-acct',
      build: { command: 'npm run build', watch_dir: './src' },
      vars: { ENV_VAR: 'bad' },
      compatibility_flags: ['nodejs_compat'],
      d1_databases: [{ binding: 'DB', database_id: '123' }],
      durable_objects: { bindings: [{ name: 'DO', class_name: 'MyDO' }] },
      queues: { producers: [{ binding: 'Q', queue: 'q' }], consumers: [] },
      services: [{ binding: 'SVC', service: 'other' }],
      triggers: { crons: ['0 * * * *'] },
      workflows: [{ name: 'wf', binding: 'WF', class_name: 'WF' }],
      unknown_extra_field: true,
    };

    const drift = validateEffectiveConfig(effective, 'nfc', 'worker_backend', 'preview', dir).join(
      '\n',
    );
    expect(drift).toMatch(/forbidden resolved config key "routes"/);
    expect(drift).toMatch(/forbidden resolved config key "account_id"/);
    expect(drift).toMatch(/forbidden resolved config key "build\.command"/);
    expect(drift).toMatch(/forbidden non-empty resolved config key "vars"/);
    expect(drift).toMatch(/forbidden non-empty resolved config key "compatibility_flags"/);
    expect(drift).toMatch(/forbidden non-empty resolved config key "d1_databases"/);
    expect(drift).toMatch(/forbidden non-empty resolved config key "durable_objects"/);
    expect(drift).toMatch(/forbidden non-empty resolved config key "queues"/);
    expect(drift).toMatch(/forbidden non-empty resolved config key "services"/);
    expect(drift).toMatch(/forbidden non-empty resolved config key "triggers"/);
    expect(drift).toMatch(/forbidden non-empty resolved config key "workflows"/);
    expect(drift).toMatch(/undeclared resolved config key "unknown_extra_field"/);
  });
});

describe('acorn AST import-free verification', () => {
  it('accepts a self-contained single-module worker', () => {
    const findings = findModuleLoadingConstructs(
      '#!/usr/bin/env node\nconst X = 1;\nexport default { fetch() { return new Response(String(X)); } };\n',
    );
    expect(findings).toEqual([]);
  });

  it('rejects static imports, export-from declarations, and dynamic import()', async () => {
    const { dir, entryPath } = makeWorkspace({
      workerCode: [
        "import helper from './helper.mjs';",
        "export { something } from './other.mjs';",
        "export * from './all.mjs';",
        "const lazy = () => import('./lazy.mjs');",
        'export default { fetch() { return helper(lazy); } };',
      ].join('\n'),
    });

    const findings = findModuleLoadingConstructs(
      [
        "import helper from './helper.mjs';",
        "export { something } from './other.mjs';",
        "export * from './all.mjs';",
        "const lazy = () => import('./lazy.mjs');",
      ].join('\n'),
    );
    expect(findings).toHaveLength(4);
    expect(findings.map((f) => f.type)).toEqual([
      'static import declaration',
      'export-from declaration',
      'export-from declaration',
      'dynamic import',
    ]);

    await expect(verifyEntryModuleImportFree(entryPath)).rejects.toThrow(/is not import-free/);
    await expect(verifyEntryModuleImportFree(path.join(dir, 'missing.mjs'))).rejects.toThrow(
      /entry module not found/,
    );
  });

  it('fails closed on invalid ES module syntax', async () => {
    const { entryPath } = makeWorkspace({ workerCode: 'export default {{{' });
    await expect(verifyEntryModuleImportFree(entryPath)).rejects.toThrow(
      /could not be parsed as an ES module/,
    );
  });
});

describe('defaultEffectiveConfigResolver & validateContract', () => {
  it('loads caller wrangler CJS module and ESM fallback cleanly', async () => {
    const { dir, configPath } = makeWorkspace({ wranglerConfig: validWorkerBackendRaw() });
    const fakeWranglerDir = path.join(dir, 'node_modules', 'wrangler');
    mkdirSync(fakeWranglerDir, { recursive: true });
    writeFileSync(
      path.join(fakeWranglerDir, 'package.json'),
      JSON.stringify({ name: 'wrangler', main: 'index.js' }),
      'utf8',
    );
    writeFileSync(
      path.join(fakeWranglerDir, 'index.js'),
      `exports.unstable_readConfig = ({ config, env }) => {
        const resolvedEnv = env === undefined ? process.env.CLOUDFLARE_ENV : env;
        return {
          name: resolvedEnv === 'production' ? 'nfc-production' : 'nfc-preview',
          main: '${path.join(dir, 'worker.mjs').replace(/\\/g, '\\\\')}',
          no_bundle: true,
          find_additional_modules: false,
          compatibility_date: '2026-11-01',
          workers_dev: resolvedEnv !== 'production',
          preview_urls: true,
          assets: { binding: 'ASSETS', directory: 'static', html_handling: 'none', not_found_handling: 'none', run_worker_first: ['/api/*', '/trigger'] },
          kv_namespaces: [{ binding: 'TAGS', id: '${PLACEHOLDER_KV_NAMESPACE_ID}' }],
        };
      };`,
      'utf8',
    );

    process.env.CLOUDFLARE_ENV = 'production';
    try {
      const result = await validateContract({
        configPath,
        workingDir: dir,
        appSlug: 'nfc',
        appClass: 'worker_backend',
        environments: ['preview', 'production'],
      });
      expect(result.effectiveByEnv.preview?.name).toBe('nfc-preview');
      expect(result.effectiveByEnv.production?.name).toBe('nfc-production');
    } finally {
      delete process.env.CLOUDFLARE_ENV;
    }
  });

  it('falls back to dynamic ESM import when wrangler package is ESM-only', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'cf-esm-wrangler-'));
    tempDirs.push(dir);
    const fakeWranglerDir = path.join(dir, 'node_modules', 'wrangler');
    mkdirSync(fakeWranglerDir, { recursive: true });
    writeFileSync(
      path.join(fakeWranglerDir, 'package.json'),
      JSON.stringify({ name: 'wrangler', type: 'module', main: 'index.mjs' }),
      'utf8',
    );
    writeFileSync(
      path.join(fakeWranglerDir, 'index.mjs'),
      'export function unstable_readConfig({ env }) { return { env }; }\n',
      'utf8',
    );

    const resolved = await defaultEffectiveConfigResolver(
      path.join(dir, 'wrangler.json'),
      'preview',
      dir,
    );
    expect(resolved.env).toBe('');
  });

  it('throws descriptive error when wrangler is not installed', async () => {
    const { dir, configPath } = makeWorkspace({ wranglerConfig: validWorkerBackendRaw() });
    await expect(defaultEffectiveConfigResolver(configPath, 'preview', dir)).rejects.toThrow(
      /wrangler is not installed/,
    );
  });

  it('validates contract using injectable resolver and fails on invalid JSON, missing file, or drift', async () => {
    const { dir, configPath } = makeWorkspace({ wranglerConfig: validWorkerBackendRaw() });
    const res = await validateContract({
      configPath: 'wrangler.json',
      workingDir: dir,
      appSlug: 'nfc',
      appClass: 'worker_backend',
      environments: ['preview'],
      resolveEffectiveConfig: async (_cfg, env) => validEffectiveWorkerBackend(dir, env),
    });
    expect(res.entryPath).toBe(path.join(dir, 'worker.mjs'));

    await expect(
      validateContract({
        configPath: 'wrangler.json',
        workingDir: dir,
        appSlug: 'nfc',
        appClass: 'worker_backend',
        environments: ['preview'],
        resolveEffectiveConfig: async () => ({
          ...validEffectiveWorkerBackend(dir, 'preview'),
          name: 'wrong-effective-name',
        }),
      }),
    ).rejects.toThrow(/P3 effective config contract failed/);

    const badRaw = validWorkerBackendRaw();
    badRaw.name = 'wrong-raw-name';
    writeFileSync(configPath, JSON.stringify(badRaw), 'utf8');
    await expect(
      validateContract({
        configPath: 'wrangler.json',
        workingDir: dir,
        appSlug: 'nfc',
        appClass: 'worker_backend',
        environments: ['preview'],
      }),
    ).rejects.toThrow(/P3 raw config contract failed/);

    writeFileSync(configPath, '{bad json', 'utf8');
    await expect(
      validateContract({
        configPath: 'wrangler.json',
        workingDir: dir,
        appSlug: 'nfc',
        appClass: 'worker_backend',
        environments: ['preview'],
      }),
    ).rejects.toThrow(/not valid JSON/);

    await expect(
      validateContract({
        configPath: 'missing.json',
        workingDir: dir,
        appSlug: 'nfc',
        appClass: 'worker_backend',
        environments: ['preview'],
      }),
    ).rejects.toThrow(/Wrangler configuration not found/);
  });

  it('rejects malformed nested raw/effective shapes and wrangler missing unstable_readConfig', async () => {
    const { dir, configPath } = makeWorkspace({ wranglerConfig: validWorkerBackendRaw() });
    const fakeWranglerDir = path.join(dir, 'node_modules', 'wrangler');
    mkdirSync(fakeWranglerDir, { recursive: true });
    writeFileSync(
      path.join(fakeWranglerDir, 'package.json'),
      JSON.stringify({ name: 'wrangler', main: 'index.js' }),
      'utf8',
    );
    writeFileSync(path.join(fakeWranglerDir, 'index.js'), 'exports.other = 1;\n', 'utf8');

    await expect(defaultEffectiveConfigResolver(configPath, 'preview', dir)).rejects.toThrow(
      /does not export unstable_readConfig/,
    );

    const weirdRaw = {
      name: 'nfc-preview',
      main: 'worker.mjs',
      no_bundle: true,
      find_additional_modules: false,
      compatibility_date: '2026-11-01',
      workers_dev: true,
      preview_urls: true,
      observability: 'bad',
      assets: 'not-an-object',
      kv_namespaces: ['not-an-object'],
      env: { production: 'not-an-object' },
    };
    const rawDrift = validateRawConfig(weirdRaw, 'nfc', 'worker_backend', dir).join('\n');
    expect(rawDrift).toMatch(/assets must be an object/);
    expect(rawDrift).toMatch(/observability must be an object/);
    expect(rawDrift).toMatch(/kv_namespaces\[0\] must be an object/);
    expect(rawDrift).toMatch(/env\.production must be an object/);

    const badEffective = {
      ...validEffectiveWorkerBackend(dir, 'preview'),
      name: 'wrong',
      main: path.join(dir, 'other.mjs'),
      no_bundle: false,
      find_additional_modules: true,
      compatibility_date: 'bad',
      workers_dev: false,
      preview_urls: false,
      build: 'bad-build',
      logfwdr: { bindings: ['x'] },
      extra_undefined: undefined,
      assets: {
        binding: 'WRONG',
        directory: '',
        not_found_handling: 'none',
        extra_asset_key: true,
      },
      kv_namespaces: [{ binding: 'OTHER', id: PLACEHOLDER_KV_NAMESPACE_ID, extra: 1 }],
    };
    const effDrift = validateEffectiveConfig(
      badEffective,
      'nfc',
      'worker_backend',
      'preview',
      dir,
    ).join('\n');
    expect(effDrift).toMatch(/resolved name must be/);
    expect(effDrift).toMatch(/resolved main must point to/);
    expect(effDrift).toMatch(/resolved no_bundle must be true/);
    expect(effDrift).toMatch(/resolved find_additional_modules must be false/);
    expect(effDrift).toMatch(/resolved compatibility_date must be/);
    expect(effDrift).toMatch(/resolved workers_dev must be true/);
    expect(effDrift).toMatch(/resolved preview_urls must be true/);
    expect(effDrift).toMatch(/forbidden resolved config key "build"/);
    expect(effDrift).toMatch(/forbidden non-empty resolved config key "logfwdr"/);
    expect(effDrift).toMatch(/resolved assets\.extra_asset_key is not permitted/);
    expect(effDrift).toMatch(/resolved assets\.binding must be "ASSETS"/);
    expect(effDrift).toMatch(/resolved assets\.directory must be a non-empty string/);
    expect(effDrift).toMatch(/kv_namespaces\[0\] must declare exactly binding and id/);

    const badStatic = {
      ...validStaticSiteRaw('blog'),
      r2_buckets: [{ binding: 'OTHER', bucket_name: 'blog-preview-media', extra: 1 }],
    };
    expect(validateRawConfig(badStatic, 'blog', 'static_site', dir).join('\n')).toMatch(
      /r2_buckets\[0\] must declare exactly binding and bucket_name/,
    );
    expect(
      validateRawConfig(
        { ...validStaticSiteRaw('blog'), r2_buckets: ['bad'] },
        'blog',
        'static_site',
        dir,
      ).join('\n'),
    ).toMatch(/r2_buckets\[0\] must be an object/);
  });
});
