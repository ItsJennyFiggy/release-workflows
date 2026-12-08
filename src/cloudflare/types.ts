export type AppClass = 'worker_backend' | 'static_site';

export type DeployEnv = 'preview' | 'production';

export type DeployMode = 'guard' | 'deploy' | 'upload' | 'promote';

export type HtmlHandling =
  | 'none'
  | 'auto-trailing-slash'
  | 'force-trailing-slash'
  | 'drop-trailing-slash';

export interface AssetsConfig {
  binding: string;
  directory: string;
  not_found_handling: string;
  html_handling?: HtmlHandling;
  run_worker_first?: boolean | string[];
}

export interface KvNamespaceConfig {
  binding: string;
  id: string;
}

export interface R2BucketConfig {
  binding: string;
  bucket_name: string;
}

export interface ObservabilityConfig {
  enabled: boolean;
}

export interface RawEnvConfig {
  name?: string;
  main?: string;
  assets?: AssetsConfig;
  r2_buckets?: R2BucketConfig[];
  kv_namespaces?: KvNamespaceConfig[];
  workers_dev?: boolean;
  preview_urls?: boolean;
  observability?: ObservabilityConfig;
}

export interface RawWranglerConfig extends RawEnvConfig {
  $schema?: string;
  no_bundle?: boolean;
  find_additional_modules?: boolean;
  compatibility_date?: string;
  env?: Record<string, unknown>;
}

export type EffectiveWranglerConfig = Record<string, unknown>;

export interface SnapshotAssetsConfig {
  binding: 'ASSETS';
  directory: string;
  not_found_handling: 'none';
  html_handling?: HtmlHandling;
  run_worker_first?: boolean | string[];
}

export interface SnapshotConfig {
  name: string;
  main: string;
  no_bundle: true;
  find_additional_modules: false;
  compatibility_date: string;
  assets: SnapshotAssetsConfig;
  kv_namespaces?: KvNamespaceConfig[];
  r2_buckets?: R2BucketConfig[];
  workers_dev: boolean;
  preview_urls: true;
  observability?: { enabled: false };
}

export interface VersionBinding {
  name: string;
  type: string;
  namespace_id?: string;
  bucket_name?: string;
  [key: string]: unknown;
}

export interface VersionScriptResource {
  etag?: string;
  handlers?: string[];
  last_deployed_from?: string;
  [key: string]: unknown;
}

export interface VersionRuntimeAssets {
  html_handling?: string;
  not_found_handling?: string;
  raw_run_worker_first?: boolean | string[];
  static_routing?: {
    user_worker?: string[];
    [key: string]: unknown;
  };
  serve_directly?: boolean;
  [key: string]: unknown;
}

export interface VersionScriptRuntime {
  compatibility_date?: string;
  assets?: VersionRuntimeAssets;
  usage_model?: string;
  [key: string]: unknown;
}

export interface WranglerVersionView {
  id: string;
  number?: number;
  metadata?: {
    created_on?: string;
    source?: string;
    has_preview?: boolean;
    [key: string]: unknown;
  };
  annotations?: Record<string, string>;
  resources?: {
    script?: VersionScriptResource;
    script_runtime?: VersionScriptRuntime;
    bindings?: VersionBinding[];
    [key: string]: unknown;
  };
}

export interface ReleaseReport {
  report_version: number;
  kind: 'cloudflare-worker-release';
  mode: 'upload' | 'deploy';
  environment: DeployEnv;
  app_slug: string;
  app_class: AppClass;
  worker_name: string;
  version_id: string;
  preview_url: string | null;
  recorded_at: string;
  entry: {
    name: 'worker.mjs';
    sha256: string;
    bytes: number;
  };
  configuration: {
    snapshot_sha256: string;
    secrets_configured: string[];
    secrets_values_redacted: true;
    account_id_recorded: false;
    api_token_recorded: false;
    tags_namespace_id_recorded: false;
  };
  verification: {
    version_view_ok: true;
    script_etag: string;
    handlers: string[];
    compatibility_date: string;
    bindings_verified: true;
  };
}

export type EffectiveConfigResolver = (
  configPath: string,
  environment: DeployEnv,
  workingDir: string,
) => Promise<EffectiveWranglerConfig>;

export interface ExecResult {
  stdout: string;
  stderr: string;
}

export type WranglerExecutor = (
  args: string[],
  options: { cwd: string; env?: NodeJS.ProcessEnv },
) => Promise<ExecResult>;

export interface DeployOptions {
  mode: DeployMode;
  environment: DeployEnv;
  appSlug: string;
  appClass: AppClass;
  configPath: string;
  workingDir: string;
  tagsNamespaceId?: string;
  secretsJson?: string;
  versionId?: string;
  versionTag?: string;
  versionMessage?: string;
  resolveEffectiveConfig?: EffectiveConfigResolver;
  execWrangler?: WranglerExecutor;
}

export interface DeployResult {
  mode: DeployMode;
  environment: DeployEnv;
  versionId?: string;
  previewUrl?: string;
  reportPath?: string;
  snapshotPath?: string;
}
