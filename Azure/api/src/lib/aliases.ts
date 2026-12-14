import { randomUUID } from 'node:crypto';
import { expiryBucket, generateLocalPart, isGeneratedLocalPart, resolveExpiry, validateDomain, validateLocalPart } from './alias';
import { audit } from './audit';
import { resolveFolder } from './folder';
import { Caller } from './auth';
import { AppConfig } from './config';
import { creationSuspendedByJobBudget } from './dispatcher';
import { addressInUseInDirectory } from './graph';
import { HttpError } from './http';
import { counters, decrement, tryIncrement } from './quota';
import { T, getEntityOrUndefined, isStatus, odata, opsQueue, table } from './storage';

export type AliasStatus = 'Pending' | 'Active' | 'Removing' | 'Removed' | 'Failed' | 'RemoveFailed';
/** State of the per-folder inbox rule for this alias (only set when a folder was chosen). */
/** Missing = the user deleted the rule in Outlook; it's recreated only when they add another alias for that folder. */
export type RuleStatus = 'Pending' | 'Applied' | 'Failed' | 'Missing';
export type OperationStatus = 'Queued' | 'Retrying' | 'Succeeded' | 'Failed';

export interface AliasRecord {
  address: string;
  domain: string;
  note?: string;
  status: AliasStatus;
  createdAt: string;
  expiresAt?: string;
  activatedAt?: string;
  removedAt?: string;
  lastOperationId?: string;
  lastError?: string;
  /** Destination folder path ('Inbox\\Shopping'); mail to the alias is moved there by an inbox rule. */
  folderPath?: string;
  /** folderKey(folderPath): groups aliases that share one inbox rule. */
  folderKey?: string;
  ruleStatus?: RuleStatus;
  ruleError?: string;
}

/**
 * Message placed on the exchange-ops queue and consumed by worker/Invoke-AnonymailWorker.ps1.
 * 'rules' changes no address: it re-syncs the inbox rules for the alias's current folder and for
 * previousFolderKey (the folder it was moved away from), after the user changed its destination.
 */
export interface ExchangeOp {
  opId: string;
  userId: string;
  type: 'add' | 'remove' | 'rules';
  address: string;
  previousFolderKey?: string;
  reason: 'user' | 'expiry' | 'admin';
  requestedAt: string;
}

const LIVE: AliasStatus[] = ['Pending', 'Active', 'Removing', 'RemoveFailed'];

export async function listAliases(userId: string): Promise<AliasRecord[]> {
  const client = await table(T.aliases);
  const out: AliasRecord[] = [];
  for await (const e of client.listEntities<AliasRecord>({ queryOptions: { filter: `PartitionKey eq ${odata(userId)}` } })) {
    out.push(strip(e));
  }
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function strip<E extends AliasRecord>(e: E): AliasRecord {
  const { address, domain, note, status, createdAt, expiresAt, activatedAt, removedAt, lastOperationId, lastError, folderPath, folderKey, ruleStatus, ruleError } = e;
  // Merge updates store cleared fields as '' (Table Storage keeps a property unless it is sent).
  return {
    address, domain, note: note || undefined, status, createdAt, expiresAt: expiresAt || undefined, activatedAt, removedAt, lastOperationId,
    lastError, folderPath: folderPath || undefined, folderKey: folderKey || undefined, ruleStatus: ruleStatus || undefined, ruleError,
  };
}

/** expiresAt: drop-dead instant (ISO 8601 with offset); omit for "never" (subject to MAX_ALIAS_LIFETIME_DAYS). */
/** folder: path segments from the mailbox root (e.g. ['Inbox', 'Shopping']); omit to leave mail in the Inbox. */
export interface CreateRequest { domain?: string; localPart?: string; note?: string; expiresAt?: string; folder?: string[] }

export async function createAlias(caller: Caller, body: CreateRequest, cfg: AppConfig): Promise<{ alias: AliasRecord; operationId: string }> {
  if (!cfg.creationEnabled) throw new HttpError(503, 'creation_suspended', 'New aliases are temporarily unavailable. Existing aliases keep working.');
  if (await creationSuspendedByJobBudget(cfg)) {
    throw new HttpError(503, 'creation_suspended', 'Monthly processing budget reached; new aliases resume next month. Existing aliases keep working.');
  }

  const domain = validateDomain(body.domain ?? cfg.aliasDomains[0], cfg);
  // A local part matching the generator's pattern is a suggestion the user accepted, which is
  // allowed even when custom names are disabled.
  const requested = body.localPart?.trim().toLowerCase() || undefined;
  const custom = requested && !isGeneratedLocalPart(requested) ? requested : undefined;
  if (custom && !cfg.allowCustomLocalPart) throw new HttpError(400, 'custom_not_allowed', 'Custom alias names are disabled.');
  const note = normaliseNote(body.note);
  const expiresAt = resolveExpiry(body.expiresAt, cfg);
  const folder = resolveFolder(body.folder);
  if (folder && !cfg.allowFolderRules) throw new HttpError(400, 'folder_rules_disabled', 'Moving alias mail to a folder is disabled.');

  const existing = await listAliases(caller.userId);
  if (existing.filter((a) => LIVE.includes(a.status)).length >= cfg.maxActiveAliasesPerUser) {
    throw new HttpError(429, 'alias_limit', `You can have at most ${cfg.maxActiveAliasesPerUser} active aliases.`);
  }

  // Reserve an address that is unique in both Anonymail and the tenant directory BEFORE anything
  // is queued. A requested name (custom or accepted suggestion) gets one try; a server-generated
  // one retries with fresh names.
  const index = await table(T.aliasIndex);
  const fixed = requested ? validateLocalPart(requested, cfg) : undefined;
  let localPart: string | undefined;
  for (let attempt = 0; attempt < (fixed ? 1 : 5) && !localPart; attempt++) {
    const candidate = fixed ?? generateLocalPart();
    if (await reserveUnique(domain, candidate, caller.userId)) localPart = candidate;
  }
  if (!localPart) {
    throw new HttpError(409, 'address_taken', fixed ? 'That address is already in use. Choose another or use a new suggestion.' : 'Could not find a free address. Try again.');
  }
  const address = `${localPart}@${domain}`;

  const daily = counters.userDaily(caller.userId);
  const monthly = counters.globalMonthly();
  const release = () => index.deleteEntity(domain, localPart!).catch(() => undefined);
  if (!(await tryIncrement(daily.pk, daily.rk, cfg.maxCreationsPerUserPerDay))) {
    await release();
    throw new HttpError(429, 'daily_limit', `You can create ${cfg.maxCreationsPerUserPerDay} aliases per day.`);
  }
  if (!(await tryIncrement(monthly.pk, monthly.rk, cfg.maxCreationsPerMonth))) {
    await Promise.all([release(), decrement(daily.pk, daily.rk)]);
    throw new HttpError(503, 'monthly_limit', 'The organisation has reached its monthly alias quota.');
  }

  const now = new Date().toISOString();
  const opId = randomUUID();
  const alias: AliasRecord = {
    address, domain, note, status: 'Pending', createdAt: now, expiresAt, lastOperationId: opId,
    ...(folder ? { folderPath: folder.path, folderKey: folder.key, ruleStatus: 'Pending' as const } : {}),
  };
  await (await table(T.aliases)).createEntity({ partitionKey: caller.userId, rowKey: address, ...alias });
  if (expiresAt) {
    await (await table(T.expiry)).upsertEntity({ partitionKey: expiryBucket(expiresAt), rowKey: address, userId: caller.userId, expiresAt });
  }
  await enqueue({ opId, userId: caller.userId, type: 'add', address, reason: 'user', requestedAt: now });
  await audit({ actor: caller.userId, action: 'alias.create.requested', target: address, outcome: 'accepted', detail: folder ? `folder=${folder.path}` : undefined });
  return { alias, operationId: opId };
}

/** Checks the directory, so a lookup failure is surfaced rather than treated as "free". */
async function inDirectory(address: string): Promise<boolean> {
  try {
    return await addressInUseInDirectory(address);
  } catch {
    throw new HttpError(503, 'uniqueness_check_failed', 'Could not confirm the address is unique. Try again shortly.');
  }
}

/**
 * Inserts the aliasindex reservation (fails on conflict, so concurrent requests can't both win),
 * then confirms no directory object already uses the address; releases the reservation if one does.
 * Reservations are never released after activation, so an address is never re-issued to someone else.
 */
async function reserveUnique(domain: string, localPart: string, userId: string): Promise<boolean> {
  const index = await table(T.aliasIndex);
  try {
    await index.createEntity({ partitionKey: domain, rowKey: localPart, userId, reservedAt: new Date().toISOString() });
  } catch (err) {
    if (isStatus(err, 409)) return false;
    throw err;
  }
  let used: boolean;
  try {
    used = await inDirectory(`${localPart}@${domain}`);
  } catch (err) {
    await index.deleteEntity(domain, localPart).catch(() => undefined);
    throw err;
  }
  if (used) {
    // Keep a tombstone so this taken address is never suggested again.
    await index.updateEntity({ partitionKey: domain, rowKey: localPart, userId: '', inDirectory: true }, 'Replace').catch(() => undefined);
    return false;
  }
  return true;
}

/**
 * Proposes a random address that is currently free in Anonymail and the directory. Nothing is
 * reserved; createAlias re-checks (and reserves) when the user accepts it.
 */
export async function suggestAddress(domainInput: string | undefined, cfg: AppConfig): Promise<{ localPart: string; domain: string; address: string }> {
  const domain = validateDomain(domainInput ?? cfg.aliasDomains[0], cfg);
  const index = await table(T.aliasIndex);
  for (let attempt = 0; attempt < 5; attempt++) {
    const localPart = generateLocalPart();
    if (await getEntityOrUndefined(index, domain, localPart)) continue;
    if (await inDirectory(`${localPart}@${domain}`)) continue;
    return { localPart, domain, address: `${localPart}@${domain}` };
  }
  throw new HttpError(503, 'no_suggestion', 'Could not find a free address. Try again.');
}

/** Trims and caps a user note; blank means "no note". */
export function normaliseNote(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'string') throw new HttpError(400, 'invalid_note', 'Note must be text.');
  return input.trim().slice(0, 200) || undefined;
}

/**
 * Fields of PATCH /aliases/{address}; only the fields present are changed.
 * note: '' or null clears it. expiresAt: ISO instant with offset, '' or null for "never" (or the
 * maximum lifetime, when one is set). folder: path segments; [] or null leaves mail in the Inbox.
 */
export interface EditRequest { note?: unknown; expiresAt?: unknown; folder?: unknown }

/** The validated outcome of an edit: what to merge into the aliases row and what must follow. */
export interface AliasEditPlan {
  /** Properties to merge; cleared values are '' because Merge keeps a property unless it is sent. */
  changes: Record<string, string>;
  alias: AliasRecord;
  expiryChanged: boolean;
  /** The destination folder changed, so the worker must re-sync the old and new folders' rules. */
  folderChanged: boolean;
  previousFolderKey?: string;
}

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/**
 * Validates an edit against the alias's current state (pure, so it is unit-tested directly).
 * The note can change on any alias that isn't removed. The expiry and folder only matter while the
 * address is on the mailbox, so they're fixed once removal starts; the folder also waits until the
 * alias is Active, because the create operation builds the rule from the row as it then finds it.
 */
export function planAliasEdit(row: AliasRecord, body: unknown, cfg: AppConfig, now = new Date()): AliasEditPlan {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'invalid_request', 'Send the fields to change.');
  const req = body as EditRequest;
  const wantsNote = has(req, 'note');
  const wantsExpiry = has(req, 'expiresAt');
  const wantsFolder = has(req, 'folder');
  if (!wantsNote && !wantsExpiry && !wantsFolder) throw new HttpError(400, 'invalid_request', 'Nothing to change.');
  if (row.status === 'Removed') throw new HttpError(409, 'alias_removed', 'Removed aliases cannot be edited.');

  const changes: Record<string, string> = {};
  const alias: AliasRecord = { ...row };

  if (wantsNote) {
    const note = normaliseNote(req.note);
    if ((row.note || undefined) !== note) { changes.note = note ?? ''; alias.note = note; }
  }

  let expiryChanged = false;
  if (wantsExpiry) {
    if (req.expiresAt !== null && typeof req.expiresAt !== 'string') throw new HttpError(400, 'invalid_expiry', 'expiresAt must be text.');
    // The maximum lifetime counts from creation, so repeated edits can't keep extending an alias.
    const expiresAt = resolveExpiry(req.expiresAt, cfg, now, new Date(row.createdAt));
    if ((row.expiresAt || undefined) !== expiresAt) {
      requireLive(row);
      changes.expiresAt = expiresAt ?? '';
      alias.expiresAt = expiresAt;
      expiryChanged = true;
    }
  }

  let folderChanged = false;
  let previousFolderKey: string | undefined;
  if (wantsFolder) {
    const folder = resolveFolder(req.folder);
    if ((row.folderKey || undefined) !== folder?.key) {
      requireLive(row);
      if (folder && !cfg.allowFolderRules) throw new HttpError(400, 'folder_rules_disabled', 'Moving alias mail to a folder is disabled.');
      if (row.status === 'Pending') throw new HttpError(409, 'operation_pending', 'The alias is still being set up. Change its folder once it is active.');
      folderChanged = true;
      previousFolderKey = row.folderKey || undefined;
      Object.assign(changes, folder
        ? { folderPath: folder.path, folderKey: folder.key, ruleStatus: 'Pending', ruleError: '' }
        : { folderPath: '', folderKey: '', ruleStatus: '', ruleError: '' });
      Object.assign(alias, { folderPath: folder?.path, folderKey: folder?.key, ruleStatus: folder ? 'Pending' : undefined, ruleError: undefined });
    }
  }
  return { changes, alias, expiryChanged, folderChanged, previousFolderKey };
}

function requireLive(row: AliasRecord) {
  if (row.status === 'Active' || row.status === 'Pending') return;
  throw new HttpError(409, 'alias_not_live', row.status === 'Failed'
    ? 'This alias was never set up, so only its note can be changed.'
    : 'This alias is being removed, so only its note can be changed.');
}

/**
 * Changes an alias's note, drop-dead date and/or destination folder. The note and date are local
 * metadata (the date only moves the alias's entry in the expiry index); a folder change queues a
 * 'rules' operation so the worker moves the address between inbox rules. None of this creates an
 * address, so it is allowed while creation is paused.
 */
export async function updateAlias(userId: string, address: string, body: unknown, actor: string, cfg: AppConfig): Promise<{ alias: AliasRecord; queued: boolean } | undefined> {
  const aliases = await table(T.aliases);
  const row = await getEntityOrUndefined<AliasRecord>(aliases, userId, address.toLowerCase());
  if (!row) return undefined;
  const plan = planAliasEdit(strip(row), body, cfg);
  if (Object.keys(plan.changes).length === 0) return { alias: plan.alias, queued: false };

  const expiry = await table(T.expiry);
  const oldExpiry = row.expiresAt || undefined;
  const newExpiry = plan.alias.expiresAt;
  // Index the new date before the row points at it, and drop the old entry last, so a failure
  // part-way never leaves the alias with no expiry entry. A stale entry is harmless: the expiry
  // scan only acts on entries that still match the alias's current expiresAt.
  if (plan.expiryChanged && newExpiry) {
    await expiry.upsertEntity({ partitionKey: expiryBucket(newExpiry), rowKey: row.address, userId, expiresAt: newExpiry }, 'Replace');
  }
  try {
    // A folder change depends on the folder we read, so it must not race another edit. Other
    // changes merge without an etag so a concurrent worker status update is never refused.
    await aliases.updateEntity({ partitionKey: userId, rowKey: row.address, ...plan.changes }, 'Merge', plan.folderChanged ? { etag: row.etag } : undefined);
  } catch (err) {
    if (isStatus(err, 412)) throw new HttpError(409, 'conflict', 'This alias changed while you were editing it. Reload and try again.');
    throw err;
  }
  if (plan.expiryChanged && oldExpiry && (!newExpiry || expiryBucket(oldExpiry) !== expiryBucket(newExpiry))) {
    await expiry.deleteEntity(expiryBucket(oldExpiry), row.address).catch((err) => { if (!isStatus(err, 404)) throw err; });
  }

  // Pending aliases never get here with a folder change (see planAliasEdit).
  const queued = plan.folderChanged;
  if (queued) {
    await enqueue({
      opId: randomUUID(), userId, type: 'rules', address: row.address, reason: 'user', requestedAt: new Date().toISOString(),
      previousFolderKey: plan.previousFolderKey,
    });
  }
  const fields = ['note', 'expiresAt', 'folderPath'].filter((k) => k in plan.changes);
  await audit({
    actor, action: 'alias.updated', target: row.address, outcome: 'accepted',
    detail: `fields=${fields.join(',')}${plan.folderChanged ? ` folder=${plan.alias.folderPath ?? 'Inbox'}` : ''}`,
  });
  return { alias: plan.alias, queued };
}

/**
 * Queues removal. Deliberately NOT gated by CREATION_ENABLED or the soft job budget,
 * so restricting creation never blocks removal or expiry.
 */
export async function requestRemoval(userId: string, address: string, reason: ExchangeOp['reason'], actor: string): Promise<{ operationId: string } | undefined> {
  const aliases = await table(T.aliases);
  const row = await getEntityOrUndefined<AliasRecord>(aliases, userId, address.toLowerCase());
  if (!row) return undefined;
  if (row.status === 'Removed' || row.status === 'Removing') return { operationId: row.lastOperationId ?? '' };
  if (row.status === 'Pending') throw new HttpError(409, 'operation_pending', 'The alias is still being created. Try again shortly.');

  const opId = randomUUID();
  const now = new Date().toISOString();
  if (row.status === 'Failed') {
    // Never reached Exchange: retire locally, nothing to remove.
    await aliases.updateEntity({ partitionKey: userId, rowKey: row.address, status: 'Removed', removedAt: now }, 'Merge', { etag: row.etag });
    return { operationId: row.lastOperationId ?? '' };
  }
  await aliases.updateEntity({ partitionKey: userId, rowKey: row.address, status: 'Removing', lastOperationId: opId }, 'Merge', { etag: row.etag });
  await enqueue({ opId, userId, type: 'remove', address: row.address, reason, requestedAt: now });
  await audit({ actor, action: 'alias.remove.requested', target: row.address, outcome: 'accepted', detail: reason });
  return { operationId: opId };
}

async function enqueue(op: ExchangeOp): Promise<void> {
  await (await table(T.operations)).createEntity({
    partitionKey: op.userId, rowKey: op.opId, type: op.type, address: op.address, reason: op.reason,
    status: 'Queued' satisfies OperationStatus, attempts: 0, requestedAt: op.requestedAt,
    ...(op.previousFolderKey ? { previousFolderKey: op.previousFolderKey } : {}),
  });
  // TTL -1: operations never silently expire from the queue.
  await (await opsQueue()).sendMessage(JSON.stringify(op), { messageTimeToLive: -1 });
}

export async function getOperation(userId: string, opId: string) {
  const row = await getEntityOrUndefined<Record<string, unknown>>(await table(T.operations), userId, opId);
  if (!row) return undefined;
  const { type, address, status, attempts, requestedAt, completedAt, error } = row;
  return { id: opId, type, address, status, attempts, requestedAt, completedAt, error };
}
