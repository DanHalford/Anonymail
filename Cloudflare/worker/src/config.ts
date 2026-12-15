/** Bindings and variables from wrangler.jsonc (vars), `wrangler secret put` and .dev.vars. */
export interface Env {
  DB: D1Database;
  /** The web page (../web/dist), served as Workers static assets. */
  ASSETS?: Fetcher;
  ALIAS_DOMAINS?: string;
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  CF_ACCOUNT_ID?: string;
  CF_API_TOKEN?: string;
  ALLOWED_USER_EMAIL_DOMAINS?: string;
  ALLOWED_DESTINATION_DOMAINS?: string;
  CREATION_ENABLED?: string;
  ALLOW_CUSTOM_LOCAL_PART?: string;
  MAX_ACTIVE_ALIASES_PER_USER?: string;
  MAX_CREATIONS_PER_USER_PER_DAY?: string;
  MAX_CREATIONS_PER_MONTH?: string;
  MAX_ALIAS_LIFETIME_DAYS?: string;
  AUDIT_RETENTION_DAYS?: string;
  RESERVED_LOCAL_PARTS?: string;
  /** Local development only: skips Cloudflare Access for requests to localhost. */
  DEV_USER_EMAIL?: string;
}

export interface AppConfig {
  aliasDomains: string[];
  accessTeamDomain: string;
  accessAud: string;
  cfAccountId: string;
  allowedUserEmailDomains: string[]; // empty = any (Access policy decides)
  allowedDestinationDomains: string[]; // besides the user's own sign-in address
  creationEnabled: boolean;
  allowCustomLocalPart: boolean;
  maxActiveAliasesPerUser: number;
  maxCreationsPerUserPerDay: number;
  maxCreationsPerMonth: number;
  maxAliasLifetimeDays: number; // 0 = no maximum
  auditRetentionDays: number;
  reservedLocalParts: string[];
  devUserEmail?: string;
}

const DEFAULT_RESERVED = [
  'abuse', 'admin', 'administrator', 'billing', 'hostmaster', 'info', 'mailer-daemon',
  'noreply', 'no-reply', 'postmaster', 'root', 'security', 'support', 'webmaster',
];

type Vars = Partial<Record<keyof Env, unknown>>;

function str(env: Vars, name: keyof Env): string | undefined {
  const v = env[name];
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
}

function list(env: Vars, name: keyof Env): string[] {
  return (str(env, name) ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function int(env: Vars, name: keyof Env, fallback: number): number {
  const raw = str(env, name);
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0 || String(n) !== raw) throw new Error(`Setting ${name} must be a non-negative integer`);
  return n;
}

function bool(env: Vars, name: keyof Env, fallback: boolean): boolean {
  const raw = str(env, name);
  return raw === undefined ? fallback : raw.toLowerCase() === 'true';
}

function required(env: Vars, name: keyof Env): string {
  const v = str(env, name);
  if (!v) throw new Error(`Missing required setting ${name}`);
  return v;
}

export function loadConfig(env: Vars): AppConfig {
  const aliasDomains = list(env, 'ALIAS_DOMAINS');
  if (aliasDomains.length === 0) throw new Error('Missing required setting ALIAS_DOMAINS');
  const devUserEmail = str(env, 'DEV_USER_EMAIL')?.toLowerCase();
  return {
    aliasDomains,
    // Access settings may be blank only when developing locally with DEV_USER_EMAIL.
    // Tolerates a pasted URL ("https://team.cloudflareaccess.com/"): only the host is wanted.
    accessTeamDomain: (devUserEmail ? str(env, 'ACCESS_TEAM_DOMAIN') ?? '' : required(env, 'ACCESS_TEAM_DOMAIN'))
      .replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase(),
    accessAud: devUserEmail ? str(env, 'ACCESS_AUD') ?? '' : required(env, 'ACCESS_AUD'),
    cfAccountId: required(env, 'CF_ACCOUNT_ID'),
    allowedUserEmailDomains: list(env, 'ALLOWED_USER_EMAIL_DOMAINS'),
    allowedDestinationDomains: list(env, 'ALLOWED_DESTINATION_DOMAINS'),
    creationEnabled: bool(env, 'CREATION_ENABLED', true),
    allowCustomLocalPart: bool(env, 'ALLOW_CUSTOM_LOCAL_PART', false),
    maxActiveAliasesPerUser: int(env, 'MAX_ACTIVE_ALIASES_PER_USER', 100),
    maxCreationsPerUserPerDay: int(env, 'MAX_CREATIONS_PER_USER_PER_DAY', 20),
    maxCreationsPerMonth: int(env, 'MAX_CREATIONS_PER_MONTH', 1000),
    maxAliasLifetimeDays: int(env, 'MAX_ALIAS_LIFETIME_DAYS', 0),
    auditRetentionDays: int(env, 'AUDIT_RETENTION_DAYS', 365),
    reservedLocalParts: str(env, 'RESERVED_LOCAL_PARTS') ? list(env, 'RESERVED_LOCAL_PARTS') : DEFAULT_RESERVED,
    devUserEmail,
  };
}

/** The domain part of an email address, lower-cased ('' if there is none). */
export function emailDomain(email: string): string {
  const at = email.lastIndexOf('@');
  return at < 0 ? '' : email.slice(at + 1).trim().toLowerCase();
}
