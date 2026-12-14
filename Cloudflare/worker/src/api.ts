import { createAlias, CreateRequest, listAliases, removeAlias, suggestAddress, updateAlias, userQuotaUsage } from './aliases';
import { authenticate } from './auth';
import { AppConfig, Env } from './config';
import { getDestinationRow, refreshVerification, setDestination, toDestination } from './destinations';
import { errorResponse, HttpError, json, readJson } from './http';

/** Routes /api/* requests. Every route except /api/health needs a valid Access token. */
export async function handleApi(req: Request, env: Env, cfg: AppConfig): Promise<Response> {
  try {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '');
    const method = req.method.toUpperCase();

    if (path === '/api/health' && method === 'GET') return json(200, { status: 'ok' });

    const caller = await authenticate(req, cfg);

    if (path === '/api/me' && method === 'GET') {
      const [destination, quotas] = await Promise.all([
        getDestinationRow(env, caller.userId).then((row) => refreshVerification(env, cfg, row)),
        userQuotaUsage(env, caller.userId),
      ]);
      return json(200, {
        email: caller.email,
        destination: toDestination(destination),
        settings: {
          aliasDomains: cfg.aliasDomains,
          creationEnabled: cfg.creationEnabled,
          allowCustomLocalPart: cfg.allowCustomLocalPart,
          allowedDestinationDomains: cfg.allowedDestinationDomains,
          maxActiveAliasesPerUser: cfg.maxActiveAliasesPerUser,
          maxCreationsPerUserPerDay: cfg.maxCreationsPerUserPerDay,
          maxAliasLifetimeDays: cfg.maxAliasLifetimeDays,
        },
        quotas,
      });
    }

    if (path === '/api/destination' && method === 'PUT') {
      const body = req.headers.get('Content-Length') === '0' || !req.body ? null : await readJson<{ email?: unknown }>(req);
      return json(200, { destination: await setDestination(caller, body, cfg, env) });
    }

    if (path === '/api/aliases' && method === 'GET') return json(200, { aliases: await listAliases(env, caller.userId) });
    if (path === '/api/aliases/suggestion' && method === 'GET') {
      return json(200, await suggestAddress(env, url.searchParams.get('domain') ?? undefined, cfg));
    }
    if (path === '/api/aliases' && method === 'POST') {
      return json(201, { alias: await createAlias(caller, await readJson<CreateRequest>(req), cfg, env) });
    }

    const one = /^\/api\/aliases\/([^/]+)$/.exec(path);
    if (one) {
      const address = decodeURIComponent(one[1]);
      if (method === 'PATCH') {
        const alias = await updateAlias(caller, address, await readJson<unknown>(req), cfg, env);
        if (!alias) throw new HttpError(404, 'not_found', 'Alias not found.');
        return json(200, { alias });
      }
      if (method === 'DELETE') {
        const alias = await removeAlias(caller, address, env);
        if (!alias) throw new HttpError(404, 'not_found', 'Alias not found.');
        return json(200, { alias });
      }
    }

    throw new HttpError(404, 'not_found', 'No such API route.');
  } catch (err) {
    return errorResponse(err);
  }
}
