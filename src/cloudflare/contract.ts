import { existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as acorn from 'acorn';
import type {
  AppClass,
  DeployEnv,
  EffectiveConfigResolver,
  EffectiveWranglerConfig,
  HtmlHandling,
  RawWranglerConfig,
} from './types';

export const ENTRY_FILENAME = 'worker.mjs';
export const PLACEHOLDER_KV_NAMESPACE_ID = '00000000000000000000000000000000';
export const KV_NAMESPACE_ID_PATTERN = /^[0-9a-f]{32}$/;
export const APP_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const VALID_HTML_HANDLING = new Set<HtmlHandling>([
  'none',
  'auto-trailing-slash',
  'force-trailing-slash',
  'drop-trailing-slash',
]);

const TOP_LEVEL_ALLOWED_KEYS = new Set([
  '$schema',
  'name',
  'main',
  'no_bundle',
  'find_additional_modules',
  'compatibility_date',
  'assets',
  'r2_buckets',
  'kv_namespaces',
  'workers_dev',
  'preview_urls',
  'observability',
  'env',
]);

const ENV_ALLOWED_KEYS = new Set([
  'name',
  'main',
  'assets',
  'r2_buckets',
  'kv_namespaces',
  'workers_dev',
  'preview_urls',
  'observability',
]);

const ALLOWED_EFFECTIVE_KEYS = new Set([
  'name',
  'main',
  'no_bundle',
  'find_additional_modules',
  'compatibility_date',
  'assets',
  'r2_buckets',
  'kv_namespaces',
  'workers_dev',
  'preview_urls',
  'observability',
]);

const ASSETS_ALLOWED_KEYS = new Set([
  'binding',
  'directory',
  'not_found_handling',
  'html_handling',
  'run_worker_first',
]);

export const MUST_BE_ABSENT_KEYS: readonly string[] = [
  'access',
  'account_id',
  'addresses',
  'ai',
  'alias',
  'base_dir',
  'browser',
  'cache',
  'compliance_region',
  'containers',
  'data_blobs',
  'dependencies_instrumentation',
  'first_party_worker',
  'images',
  'keep_names',
  'keep_vars',
  'limits',
  'logpush',
  'media',
  'minify',
  'pages_build_output_dir',
  'placement',
  'preserve_file_names',
  'previews',
  'route',
  'routes',
  'secrets',
  'send_metrics',
  'site',
  'stream',
  'streaming_tail_consumers',
  'tail_consumers',
  'text_blobs',
  'tsconfig',
  'upload_source_maps',
  'version_metadata',
  'wasm_modules',
  'zone_id',
];

export const MUST_BE_EMPTY_KEYS: readonly string[] = [
  'agent_memory',
  'ai_search',
  'ai_search_namespaces',
  'analytics',
  'analytics_engine_datasets',
  'artifacts',
  'cloudchamber',
  'compatibility_flags',
  'connect',
  'd1_databases',
  'define',
  'dispatch_namespaces',
  'durable_objects',
  'exports',
  'flagship',
  'hyperdrive',
  'k2',
  'logfwdr',
  'migrations',
  'mtls_certificates',
  'oidc_tokens',
  'pipelines',
  'queues',
  'ratelimits',
  'realtimekit',
  'rules',
  'secrets_store_secrets',
  'send_email',
  'services',
  'triggers',
  'unsafe',
  'unsafe_hello_world',
  'vars',
  'vectorize',
  'vpc_networks',
  'vpc_services',
  'worker_loaders',
  'workflows',
];

const IGNORED_EFFECTIVE_KEYS = new Set([
  'configPath',
  'definedEnvironments',
  'dev',
  'jsx_factory',
  'jsx_fragment',
  'python_modules',
  'targetEnvironment',
  'topLevelName',
  'userConfigPath',
]);

export interface ModuleImportFinding {
  type: 'static import declaration' | 'export-from declaration' | 'dynamic import';
  specifier: string | null;
  line: number | null;
  column: number | null;
}

export interface ContractValidationResult {
  raw: RawWranglerConfig;
  effectiveByEnv: Partial<Record<DeployEnv, EffectiveWranglerConfig>>;
  entryPath: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function definedKeys(value: Record<string, unknown>): string[] {
  return Object.keys(value).filter((key) => value[key] !== undefined);
}

export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_PATTERN.test(value)) {
    return false;
  }
  const [year, month, day] = value.split('-').map(Number);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

export function expectedWorkerName(appSlug: string, env: DeployEnv): string {
  return `${appSlug}-${env}`;
}

export function expectedMediaBucketName(appSlug: string, env: DeployEnv): string {
  return `${appSlug}-${env}-media`;
}

function isEmptyEffectiveValue(key: string, value: unknown): boolean {
  if (value === undefined || value === null) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (!isPlainObject(value)) {
    return false;
  }
  const keys = definedKeys(value);
  if (key === 'durable_objects' || key === 'logfwdr') {
    return (
      keys.every((subKey) => subKey === 'bindings') &&
      Array.isArray(value.bindings ?? []) &&
      ((value.bindings as unknown[] | undefined) ?? []).length === 0
    );
  }
  if (key === 'queues') {
    return (
      keys.every((subKey) => subKey === 'producers' || subKey === 'consumers') &&
      Array.isArray(value.producers ?? []) &&
      ((value.producers as unknown[] | undefined) ?? []).length === 0 &&
      Array.isArray(value.consumers ?? []) &&
      ((value.consumers as unknown[] | undefined) ?? []).length === 0
    );
  }
  return keys.length === 0;
}

function validateAssets(value: unknown, configDir: string, label: string, drift: string[]): void {
  if (!isPlainObject(value)) {
    drift.push(`${label} must be an object`);
    return;
  }
  for (const key of definedKeys(value)) {
    if (!ASSETS_ALLOWED_KEYS.has(key)) {
      drift.push(`${label}.${key} is not permitted by the platform contract`);
    }
  }
  if (value.binding !== 'ASSETS') {
    drift.push(
      `${label}.binding must be "ASSETS" (found ${JSON.stringify(value.binding ?? null)})`,
    );
  }
  if (typeof value.directory !== 'string' || value.directory.trim().length === 0) {
    drift.push(`${label}.directory must be a non-empty string`);
  } else {
    const resolvedDir = path.resolve(configDir, value.directory);
    if (!existsSync(resolvedDir) || !statSync(resolvedDir).isDirectory()) {
      drift.push(`${label}.directory ${JSON.stringify(value.directory)} does not exist on disk`);
    }
  }
  if (value.not_found_handling !== 'none') {
    drift.push(
      `${label}.not_found_handling must be "none" (found ${JSON.stringify(value.not_found_handling ?? null)})`,
    );
  }
  if (value.html_handling !== undefined) {
    if (
      typeof value.html_handling !== 'string' ||
      !VALID_HTML_HANDLING.has(value.html_handling as HtmlHandling)
    ) {
      drift.push(
        `${label}.html_handling must be one of none, auto-trailing-slash, force-trailing-slash, drop-trailing-slash`,
      );
    }
  }
  if (value.run_worker_first !== undefined) {
    const rwf = value.run_worker_first;
    const validBoolean = typeof rwf === 'boolean';
    const validList =
      Array.isArray(rwf) && rwf.every((item) => typeof item === 'string' && item.trim().length > 0);
    if (!validBoolean && !validList) {
      drift.push(
        `${label}.run_worker_first must be a boolean or an array of non-empty path strings`,
      );
    }
  }
}

function validateObservability(value: unknown, label: string, drift: string[]): void {
  if (value === undefined) {
    return;
  }
  if (!isPlainObject(value)) {
    drift.push(`${label} must be an object with { enabled: false }`);
    return;
  }
  const keys = definedKeys(value);
  if (keys.length !== 1 || keys[0] !== 'enabled' || value.enabled !== false) {
    drift.push(`${label}, when present, must be exactly { enabled: false }`);
  }
}

function validateClassBindings(
  scope: Record<string, unknown>,
  appSlug: string,
  appClass: AppClass,
  env: DeployEnv,
  prefix: string,
  drift: string[],
): void {
  const kvNamespaces = scope.kv_namespaces;
  const r2Buckets = scope.r2_buckets;

  if (appClass === 'worker_backend') {
    if (r2Buckets !== undefined && (!Array.isArray(r2Buckets) || r2Buckets.length > 0)) {
      drift.push(`${prefix}r2_buckets must be absent or empty for worker_backend`);
    }
    if (!Array.isArray(kvNamespaces) || kvNamespaces.length !== 1) {
      drift.push(`${prefix}kv_namespaces must contain exactly 1 TAGS binding for worker_backend`);
      return;
    }
    const [kv] = kvNamespaces;
    if (!isPlainObject(kv)) {
      drift.push(`${prefix}kv_namespaces[0] must be an object`);
      return;
    }
    const kvKeys = definedKeys(kv).sort().join(',');
    if (kvKeys !== 'binding,id') {
      drift.push(`${prefix}kv_namespaces[0] must declare exactly binding and id`);
    }
    if (kv.binding !== 'TAGS') {
      drift.push(
        `${prefix}kv_namespaces[0].binding must be "TAGS" (found ${JSON.stringify(kv.binding ?? null)})`,
      );
    }
    if (kv.id !== PLACEHOLDER_KV_NAMESPACE_ID) {
      drift.push(
        `${prefix}kv_namespaces[0].id must be the placeholder ${PLACEHOLDER_KV_NAMESPACE_ID} in committed config`,
      );
    }
    return;
  }

  // static_site
  if (kvNamespaces !== undefined && (!Array.isArray(kvNamespaces) || kvNamespaces.length > 0)) {
    drift.push(`${prefix}kv_namespaces must be absent or empty for static_site`);
  }
  if (!Array.isArray(r2Buckets) || r2Buckets.length !== 1) {
    drift.push(`${prefix}r2_buckets must contain exactly 1 MEDIA_BUCKET binding for static_site`);
    return;
  }
  const [bucket] = r2Buckets;
  if (!isPlainObject(bucket)) {
    drift.push(`${prefix}r2_buckets[0] must be an object`);
    return;
  }
  const r2Keys = definedKeys(bucket).sort().join(',');
  if (r2Keys !== 'binding,bucket_name') {
    drift.push(`${prefix}r2_buckets[0] must declare exactly binding and bucket_name`);
  }
  if (bucket.binding !== 'MEDIA_BUCKET') {
    drift.push(
      `${prefix}r2_buckets[0].binding must be "MEDIA_BUCKET" (found ${JSON.stringify(bucket.binding ?? null)})`,
    );
  }
  const expectedBucket = expectedMediaBucketName(appSlug, env);
  if (bucket.bucket_name !== expectedBucket) {
    drift.push(
      `${prefix}r2_buckets[0].bucket_name must be ${JSON.stringify(expectedBucket)} (found ${JSON.stringify(bucket.bucket_name ?? null)})`,
    );
  }
}

function validateRawScope(
  scope: Record<string, unknown>,
  appSlug: string,
  appClass: AppClass,
  env: DeployEnv,
  configDir: string,
  prefix: string,
  drift: string[],
): void {
  const expectedName = expectedWorkerName(appSlug, env);
  if (scope.name !== expectedName) {
    drift.push(
      `${prefix}name must be ${JSON.stringify(expectedName)} (found ${JSON.stringify(scope.name ?? null)})`,
    );
  }
  if (scope.main !== ENTRY_FILENAME) {
    drift.push(
      `${prefix}main must be ${JSON.stringify(ENTRY_FILENAME)} (found ${JSON.stringify(scope.main ?? null)})`,
    );
  }
  const expectedWorkersDev = env === 'preview';
  if (scope.workers_dev !== expectedWorkersDev) {
    drift.push(
      `${prefix}workers_dev must be ${expectedWorkersDev} for ${env} (found ${JSON.stringify(scope.workers_dev ?? null)})`,
    );
  }
  if (scope.preview_urls !== true) {
    drift.push(
      `${prefix}preview_urls must be true (found ${JSON.stringify(scope.preview_urls ?? null)})`,
    );
  }
  validateAssets(scope.assets, configDir, `${prefix}assets`, drift);
  validateObservability(scope.observability, `${prefix}observability`, drift);
  validateClassBindings(scope, appSlug, appClass, env, prefix, drift);
}

/**
 * Validate raw parsed `wrangler.json` against the P3 mirror contract for BOTH
 * `preview` (top-level) and `production` (`env.production`).
 */
export function validateRawConfig(
  raw: unknown,
  appSlug: string,
  appClass: AppClass,
  configDir: string,
): string[] {
  if (!APP_SLUG_PATTERN.test(appSlug)) {
    return [`invalid app_slug ${JSON.stringify(appSlug)}: expected lowercase alphanumeric/hyphens`];
  }
  if (!isPlainObject(raw)) {
    return ['wrangler.json must be a JSON object'];
  }

  const drift: string[] = [];

  for (const key of Object.keys(raw)) {
    if (!TOP_LEVEL_ALLOWED_KEYS.has(key)) {
      drift.push(`forbidden or undeclared top-level key "${key}"`);
    }
  }

  if (raw.no_bundle !== true) {
    drift.push(`no_bundle must be true (found ${JSON.stringify(raw.no_bundle ?? null)})`);
  }
  if (raw.find_additional_modules !== false) {
    drift.push(
      `find_additional_modules must be false (found ${JSON.stringify(raw.find_additional_modules ?? null)})`,
    );
  }
  if (!isValidIsoDate(raw.compatibility_date)) {
    drift.push(
      `compatibility_date must be a valid YYYY-MM-DD date (found ${JSON.stringify(raw.compatibility_date ?? null)})`,
    );
  }

  validateRawScope(raw, appSlug, appClass, 'preview', configDir, '', drift);

  if (!isPlainObject(raw.env)) {
    drift.push('env.production must be declared');
    return drift;
  }

  for (const envName of Object.keys(raw.env)) {
    if (envName !== 'production') {
      drift.push(`unexpected environment "env.${envName}"; only "production" is permitted`);
    }
  }

  const prodEnv = raw.env.production;
  if (!isPlainObject(prodEnv)) {
    drift.push('env.production must be an object');
    return drift;
  }

  for (const key of Object.keys(prodEnv)) {
    if (!ENV_ALLOWED_KEYS.has(key)) {
      drift.push(`forbidden or undeclared key "env.production.${key}"`);
    }
  }

  validateRawScope(prodEnv, appSlug, appClass, 'production', configDir, 'env.production.', drift);

  return drift;
}

/**
 * Validate Wrangler's resolved effective config for one target environment
 * against the P3 mirror contract and forbidden key rules.
 */
export function validateEffectiveConfig(
  effective: EffectiveWranglerConfig,
  appSlug: string,
  appClass: AppClass,
  env: DeployEnv,
  configDir: string,
): string[] {
  if (!isPlainObject(effective)) {
    return ['resolved Wrangler config must be an object'];
  }

  const drift: string[] = [];

  for (const key of Object.keys(effective)) {
    const value = effective[key];
    if (value === undefined) {
      continue;
    }
    if (ALLOWED_EFFECTIVE_KEYS.has(key) || IGNORED_EFFECTIVE_KEYS.has(key)) {
      continue;
    }
    if (key === 'build') {
      if (isPlainObject(value)) {
        for (const buildKey of definedKeys(value)) {
          if (buildKey !== 'watch_dir') {
            drift.push(`forbidden resolved config key "build.${buildKey}"`);
          }
        }
      } else {
        drift.push('forbidden resolved config key "build"');
      }
      continue;
    }
    if (MUST_BE_ABSENT_KEYS.includes(key)) {
      drift.push(`forbidden resolved config key "${key}"`);
      continue;
    }
    if (MUST_BE_EMPTY_KEYS.includes(key)) {
      if (!isEmptyEffectiveValue(key, value)) {
        drift.push(`forbidden non-empty resolved config key "${key}"`);
      }
      continue;
    }
    drift.push(`undeclared resolved config key "${key}"`);
  }

  const expectedName = expectedWorkerName(appSlug, env);
  if (effective.name !== expectedName) {
    drift.push(
      `resolved name must be ${JSON.stringify(expectedName)} (found ${JSON.stringify(effective.name ?? null)})`,
    );
  }

  const resolvedMain =
    typeof effective.main === 'string' ? path.resolve(configDir, effective.main) : null;
  const expectedMain = path.resolve(configDir, ENTRY_FILENAME);
  if (resolvedMain !== expectedMain) {
    drift.push(
      `resolved main must point to ${ENTRY_FILENAME} (found ${JSON.stringify(effective.main ?? null)})`,
    );
  }

  if (effective.no_bundle !== true) {
    drift.push(
      `resolved no_bundle must be true (found ${JSON.stringify(effective.no_bundle ?? null)})`,
    );
  }
  if (effective.find_additional_modules !== false) {
    drift.push(
      `resolved find_additional_modules must be false (found ${JSON.stringify(effective.find_additional_modules ?? null)})`,
    );
  }
  if (!isValidIsoDate(effective.compatibility_date)) {
    drift.push(
      `resolved compatibility_date must be a valid YYYY-MM-DD date (found ${JSON.stringify(effective.compatibility_date ?? null)})`,
    );
  }

  const expectedWorkersDev = env === 'preview';
  if (effective.workers_dev !== expectedWorkersDev) {
    drift.push(
      `resolved workers_dev must be ${expectedWorkersDev} (found ${JSON.stringify(effective.workers_dev ?? null)})`,
    );
  }
  if (effective.preview_urls !== true) {
    drift.push(
      `resolved preview_urls must be true (found ${JSON.stringify(effective.preview_urls ?? null)})`,
    );
  }

  validateAssets(effective.assets, configDir, 'resolved assets', drift);
  validateObservability(effective.observability, 'resolved observability', drift);
  validateClassBindings(effective, appSlug, appClass, env, 'resolved ', drift);

  return drift;
}

/**
 * Resolve Wrangler's `unstable_readConfig` from the caller repository's
 * installed `wrangler` package, supporting both CommonJS and ESM exports.
 */
export const defaultEffectiveConfigResolver: EffectiveConfigResolver = async (
  configPath: string,
  environment: DeployEnv,
  workingDir: string,
): Promise<EffectiveWranglerConfig> => {
  const req = createRequire(path.join(path.resolve(workingDir), 'package.json'));
  let resolvedPath: string;
  try {
    resolvedPath = req.resolve('wrangler');
  } catch (error) {
    throw new Error(
      `wrangler is not installed in ${workingDir}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let wranglerModule: Record<string, unknown>;
  try {
    wranglerModule = req(resolvedPath) as Record<string, unknown>;
  } catch {
    wranglerModule = (await import(pathToFileURL(resolvedPath).href)) as Record<string, unknown>;
  }

  const readConfig = wranglerModule.unstable_readConfig;
  if (typeof readConfig !== 'function') {
    throw new Error('installed wrangler does not export unstable_readConfig');
  }

  return (
    readConfig as (
      args: { config: string; env?: string },
      options?: { hideWarnings?: boolean },
    ) => EffectiveWranglerConfig
  )(
    {
      config: configPath,
      // Explicitly pass '' for preview so Wrangler does not fall back to CLOUDFLARE_ENV.
      env: environment === 'production' ? 'production' : '',
    },
    { hideWarnings: true },
  );
};

interface AstNode {
  type?: unknown;
  source?: { value?: unknown } | null;
  loc?: { start?: { line: number; column: number } };
  [key: string]: unknown;
}

const SKIP_AST_KEYS = new Set(['loc', 'start', 'end', 'range']);

/**
 * Parse `worker.mjs` with `acorn` and verify it contains zero static imports,
 * export-from declarations, or dynamic `import()` expressions.
 */
export function findModuleLoadingConstructs(source: string): ModuleImportFinding[] {
  const ast = acorn.parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    locations: true,
    allowHashBang: true,
  }) as unknown as AstNode;

  const findings: ModuleImportFinding[] = [];

  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    if (!value || typeof value !== 'object') {
      return;
    }
    const node = value as AstNode;
    const loc = node.loc?.start;
    const line = loc?.line ?? null;
    const column = loc?.column ?? null;

    if (node.type === 'ImportDeclaration') {
      findings.push({
        type: 'static import declaration',
        specifier: typeof node.source?.value === 'string' ? node.source.value : null,
        line,
        column,
      });
    } else if (node.type === 'ExportNamedDeclaration' && node.source) {
      findings.push({
        type: 'export-from declaration',
        specifier: typeof node.source.value === 'string' ? node.source.value : null,
        line,
        column,
      });
    } else if (node.type === 'ExportAllDeclaration') {
      findings.push({
        type: 'export-from declaration',
        specifier: typeof node.source?.value === 'string' ? node.source.value : null,
        line,
        column,
      });
    } else if (node.type === 'ImportExpression') {
      findings.push({
        type: 'dynamic import',
        specifier: null,
        line,
        column,
      });
    }

    for (const key of Object.keys(node)) {
      if (SKIP_AST_KEYS.has(key)) {
        continue;
      }
      visit(node[key]);
    }
  };

  visit(ast);
  return findings;
}

export async function verifyEntryModuleImportFree(entryPath: string): Promise<void> {
  if (!existsSync(entryPath)) {
    throw new Error(`entry module not found: ${entryPath}`);
  }
  const source = await readFile(entryPath, 'utf8');
  let findings: ModuleImportFinding[];
  try {
    findings = findModuleLoadingConstructs(source);
  } catch (error) {
    throw new Error(
      `entry module ${path.basename(entryPath)} could not be parsed as an ES module: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (findings.length > 0) {
    const details = findings
      .map((f) => {
        const spec = f.specifier !== null ? ` (${JSON.stringify(f.specifier)})` : '';
        const at = f.line !== null ? ` at ${f.line}:${f.column}` : '';
        return `${f.type}${spec}${at}`;
      })
      .join('; ');
    throw new Error(`entry module ${path.basename(entryPath)} is not import-free: ${details}`);
  }
}

/**
 * Enforce the full P3 contract:
 * 1. Parse `wrangler.json` and validate BOTH `preview` and `production` raw scopes.
 * 2. Resolve and validate effective config via `wrangler.unstable_readConfig` for each target env.
 * 3. Prove `worker.mjs` exists and is import-free via `acorn` AST inspection.
 */
export async function validateContract(params: {
  configPath: string;
  workingDir: string;
  appSlug: string;
  appClass: AppClass;
  environments: DeployEnv[];
  resolveEffectiveConfig?: EffectiveConfigResolver;
}): Promise<ContractValidationResult> {
  const { configPath, workingDir, appSlug, appClass, environments } = params;
  const resolvedConfigPath = path.resolve(workingDir, configPath);
  if (!existsSync(resolvedConfigPath)) {
    throw new Error(`Wrangler configuration not found: ${resolvedConfigPath}`);
  }

  const rawText = await readFile(resolvedConfigPath, 'utf8');
  let rawParsed: unknown;
  try {
    rawParsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `wrangler.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const configDir = path.dirname(resolvedConfigPath);
  const rawDrift = validateRawConfig(rawParsed, appSlug, appClass, configDir);
  if (rawDrift.length > 0) {
    throw new Error(`P3 raw config contract failed:\n  - ${rawDrift.join('\n  - ')}`);
  }

  const resolver = params.resolveEffectiveConfig ?? defaultEffectiveConfigResolver;
  const effectiveByEnv: Partial<Record<DeployEnv, EffectiveWranglerConfig>> = {};

  for (const env of environments) {
    const effective = await resolver(resolvedConfigPath, env, workingDir);
    const effectiveDrift = validateEffectiveConfig(effective, appSlug, appClass, env, configDir);
    if (effectiveDrift.length > 0) {
      throw new Error(
        `P3 effective config contract failed for ${env}:\n  - ${effectiveDrift.join('\n  - ')}`,
      );
    }
    effectiveByEnv[env] = effective;
  }

  const entryPath = path.resolve(configDir, ENTRY_FILENAME);
  await verifyEntryModuleImportFree(entryPath);

  return {
    raw: rawParsed as RawWranglerConfig,
    effectiveByEnv,
    entryPath,
  };
}
