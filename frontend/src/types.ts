/** Shapes of the backend API responses used by the UI. */

export type Role = 'admin' | 'global_maintainer' | 'global_operator' | 'global_auditor' | 'stack_member';
export type GrantLevel = 'view' | 'deploy' | 'manage' | 'admin';
export type DeployStatus = 'idle' | 'running' | 'success' | 'failed';

export interface PublicUser {
  id: number;
  email: string;
  name: string;
  role: Role;
  is_active: boolean;
  created_at: string;
  last_login_at: string | null;
  /** Signing in with the password also takes a code from an authenticator app. */
  two_factor: boolean;
  /** How many passkeys they have; only in the admin's user list. */
  passkeys?: number;
}

// ---- Docker (passed through from the Engine API) ----

export interface ContainerPort {
  IP?: string;
  PrivatePort: number;
  PublicPort?: number;
  Type: string;
}

/** A Docker host Docker Web UI manages (GET /api/environments). */
export interface EnvironmentSummary {
  id: number;
  slug: string;
  name: string;
  kind: 'local' | 'ssh';
  status: { state: 'connected' | 'connecting' | 'error'; error?: string };
  /** Address for links to published ports; null: the address the UI was opened with. */
  publicHost: string | null;
}

/** What the current user may do with a container; the server decides (backend: auth/access.ts). */
export interface ContainerAccess {
  /** Start, stop, restart, kill, and its own bandwidth limit. */
  control: boolean;
  remove: boolean;
  terminal: boolean;
}

export interface ContainerSummary {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Created: number;
  Ports: ContainerPort[];
  Labels: Record<string, string>;
  Health?: { Status: string };
  /** The container Docker Web UI itself runs in. */
  Self?: boolean;
  access: ContainerAccess;
  /** Id of the image the container runs (sha256:…). */
  ImageID?: string;
  Mounts?: Array<{ Type: string; Name?: string; Source?: string; Destination?: string }>;
}

export interface ContainerStats {
  /** 100 = one full core. Shown as a share of the whole host instead: see `cpuShare`. */
  cpuPct: number;
  cpuCores: number;
  memUsage: number;
  memLimit: number;
  memPct: number;
  netIn: number;
  netOut: number;
  blkRead: number;
  blkWrite: number;
}

/** `/api/containers/stats`: stats per full container id (null if they could not be read). */
export type StatsMap = Record<string, ContainerStats | null>;

export interface ContainerInspect {
  access: ContainerAccess;
  /** The full container id. */
  Id: string;
  Name: string;
  /** ISO timestamp */
  Created: string;
  Config: { Image: string; Labels: Record<string, string> | null };
  State: { Status: string; Pid: number; ExitCode: number; Health?: { Status: string } };
  HostConfig: { RestartPolicy?: { Name: string }; Memory?: number };
  NetworkSettings?: { Ports?: Record<string, Array<{ HostIp: string; HostPort: string }> | null> };
  Mounts?: Array<{ Type: string; Name?: string; Source: string; Destination: string; RW: boolean }>;
}

export interface ImageSummary {
  Id: string;
  RepoTags: string[] | null;
  /** `repo@sha256:…`; often still known for an image whose tag moved on to a newer version. */
  RepoDigests?: string[] | null;
  Size: number;
  /** Unix seconds */
  Created: number;
  Containers: number;
}

export interface VolumeSummary {
  Name: string;
  Driver: string;
  CreatedAt?: string;
  size: number;
  refCount: number;
  /** Whether the user may export, import and browse its files. */
  files: boolean;
}

export interface NetworkSummary {
  Id: string;
  Name: string;
  Driver: string;
  Scope: string;
  Containers?: Record<string, unknown>;
}

export interface HostInfo {
  version: string;
  os: string;
  arch: string;
  name: string;
  nCPU: number;
  memTotal: number;
}

export interface StatusResponse {
  info: HostInfo;
  counts: { running: number; exited: number; paused: number; restarting: number; total: number; images: number };
}

export interface SystemUsage {
  disk: { images: number; containers: number; volumes: number; buildCache: number };
  info: HostInfo;
}

// ---- Stacks ----

export interface StackSummary {
  id: number;
  name: string;
  trusted: boolean;
  allow_build: boolean;
  /** AI agents (MCP) may read and change the .env values. */
  mcp_env_access: boolean;
  auto_redeploy_cron: string | null;
  /** The time zone the schedule is meant in. */
  auto_redeploy_timezone: string;
  /** Null without a schedule, or if it never runs. */
  next_redeploy_at: string | null;
  last_deploy_status: DeployStatus | null;
  last_deploy_error: string | null;
  last_deployed_at: string | null;
  created_at: string;
  updated_at: string;
  has_manifest: boolean;
  level: GrantLevel | null;
  /** Containers of the stack on its server and how many run (only in the stack list; null: server unreachable). */
  containers?: number | null;
  running?: number | null;
}

export interface StackDetail extends StackSummary {
  /** Null without manage access, like `env`. */
  manifest: string | null;
  env: string | null;
  /** Host folder of the stack's files; only for users who can manage the stack. */
  files_dir: string | null;
}

/** A compose project running on the host that was not created in this app (`/api/external-stacks`). */
export interface ExternalStack {
  name: string;
  services: string[];
  containers: number;
  running: number;
  workingDir: string | null;
  configFiles: string[];
  self: boolean;
}

/** A container port and where it is published on the host (backend: dockerclient/client.ts). */
export interface PortMapping {
  containerPort: number;
  hostPort: number | null;
  /** null when bound to all interfaces */
  hostIp: string | null;
  protocol: string;
}

export interface StackContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  health: string | null;
  restarting: boolean;
  ports: PortMapping[];
  /** Missing from servers still running an older backend. */
  mounts?: ContainerMount[];
}

/** A volume of a stack, found by compose's labels so it is listed while the stack is down (backend: compose/volumes.ts). */
export interface StackVolume {
  name: string;
  /** Key in the compose file (`pgdata`), if compose created the volume. */
  key: string | null;
  external: boolean;
  driver: string;
  size: number;
  containers: Array<{ id: string; name: string; state: string }>;
  /** Containers that may be writing to it; export and import are refused while there are any. */
  activeUsers: string[];
  /** Whether the user may export and import its files. */
  files: boolean;
}

/** A volume or host folder mounted into a container (backend: compose/jobs.ts). */
export interface ContainerMount {
  type: string;
  /** Volume name (volumes only). */
  name: string | null;
  source: string;
  destination: string;
  readOnly: boolean;
}

/** What can run for a stack, one at a time. */
export type StackJob = 'up' | 'down' | 'backup' | 'restore' | 'rollback';

export interface DeployJob {
  id: number;
  stack_id: number;
  action: StackJob;
  status: 'running' | 'success' | 'failed';
  triggered_by_label: string | null;
  started_at: string;
  finished_at: string | null;
}

/** Events on `/api/stacks/:name/stream`. */
/** What a deploy downloads for one image, nothing if it is up to date: its layers that are not on the server yet, with their bytes. */
export interface ImagePull {
  image: string;
  services: string[];
  layers: Record<string, number>;
}

export type JobEvent =
  | { type: 'log'; stream: 'stdout' | 'stderr'; line: string; ts: number }
  | { type: 'status'; containers: StackContainer[]; ts: number }
  | { type: 'sizes'; images: ImagePull[] }
  | { type: 'done'; ok: boolean; exitCode?: number; durationMs?: number; loaded?: boolean };

export interface Grant {
  user_id: number;
  email: string;
  name: string;
  level: GrantLevel;
}

export interface GrantsResponse {
  grants: Grant[];
  users: Array<Pick<PublicUser, 'id' | 'email' | 'name'>>;
}

// ---- Live events (`/api/ws/events`) ----

export interface LiveContainer {
  id: string;
  name: string;
  image: string;
  state: string;
  health: string | null;
  project: string | null;
}

export type HubEvent =
  | { type: 'ready' }
  | { type: 'containers.upsert'; data: LiveContainer }
  | { type: 'containers.remove'; data: { id: string } }
  /** A deploy, backup … of a stack has started, whoever started it. */
  | { type: 'stack.job'; data: { project: string; action: StackJob; pullAll: boolean } }
  /** A stack's images were looked up in their registries after a deploy: `/api/updates` has news. */
  | { type: 'updates.checked'; data: { project: string } }
  | { type: 'event'; data: { kind: string; action?: string; id: string } };

// ---- Admin ----

export interface AuditEntry {
  id: number;
  actor_type: 'user' | 'token' | 'system';
  actor_label: string | null;
  action: string;
  resource: string | null;
  resource_id: string | null;
  ip: string | null;
  detail: unknown;
  created_at: string;
}

export interface ApiToken {
  id: number;
  name: string;
  stack_name?: string | null;
  scopes: string[];
  expires_at: string | null;
  revoked_at: string | null;
  last_used_at?: string | null;
  /** AI-agent tokens: who created it, and whether that is the current user. */
  created_by_email?: string | null;
  mine?: boolean;
}

export interface Registry {
  id: number;
  name: string;
  server_url: string;
  username: string | null;
  enabled: boolean;
  has_token: boolean;
  created_at: string;
  last_verified_at: string | null;
}

export type InboundKind = 'github' | 'dockerhub' | 'generic';

export interface InboundHook {
  id: number;
  kind: InboundKind;
  name: string;
  stack_name: string;
  /** Slug of the server the stack runs on. */
  environment: string;
  enabled: boolean;
  config: { repo?: string; branch?: string; events?: string[] } | null;
  has_secret: boolean;
  last_triggered_at: string | null;
  created_at: string;
}

export type OutboundTarget = 'discord' | 'slack' | 'telegram' | 'ntfy' | 'generic';

export interface OutboundHook {
  id: number;
  name: string;
  target_type: OutboundTarget;
  url: string;
  events: string[];
  enabled: boolean;
}

/** A bandwidth limit in Mbit/s per direction; null means unlimited. */
export interface BandwidthRates {
  downMbit: number | null;
  upMbit: number | null;
}

export interface BandwidthApplyStatus {
  state: 'applied' | 'removed' | 'skipped' | 'error';
  message: string;
  at: string;
}

export interface ContainerBandwidth {
  name: string;
  stack: string | null;
  own: BandwidthRates | null;
  stackDefault: BandwidthRates | null;
  effective: (BandwidthRates & { source: 'container' | 'stack' }) | null;
  skipReason: string | null;
  status: BandwidthApplyStatus | null;
}

export interface StackBandwidth {
  stack: string;
  limit: BandwidthRates | null;
}
