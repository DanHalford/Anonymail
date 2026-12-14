import { handleApi } from './api';
import { AppConfig, Env, loadConfig } from './config';
import { errorResponse, HttpError } from './http';
import { handleEmail } from './routing';
import { runHousekeeping } from './scheduled';

let cached: { env: Env; cfg: AppConfig } | undefined;

/** Parses settings once per isolate; a misconfiguration fails loudly on first use. */
function config(env: Env): AppConfig {
  if (!cached || cached.env !== env) cached = { env, cfg: loadConfig(env) };
  return cached.cfg;
}

export default {
  async fetch(req, env) {
    const { pathname } = new URL(req.url);
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      let cfg: AppConfig;
      try {
        cfg = config(env);
      } catch (err) {
        console.error('Invalid configuration', err);
        return errorResponse(new HttpError(503, 'not_configured', 'Anonymail is not configured correctly.'));
      }
      return handleApi(req, env, cfg);
    }
    // Normally only /api/* reaches the Worker (run_worker_first); anything else is the web page.
    if (env.ASSETS) return env.ASSETS.fetch(req);
    return new Response('Anonymail: the web page is not deployed. Build ../web and set "assets" in wrangler.jsonc.', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },

  // Mail delivery doesn't need the full configuration, so a settings mistake never stops it.
  async email(message, env, ctx) {
    await handleEmail(message, env, ctx);
  },

  async scheduled(_controller, env) {
    const result = await runHousekeeping(env, config(env));
    if (result.expired > 0) console.log(`Expired ${result.expired} aliases; pruned ${result.auditPruned} audit rows.`);
  },
} satisfies ExportedHandler<Env>;
