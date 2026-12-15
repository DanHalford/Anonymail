import { createRemoteJWKSet, jwtVerify, JWTPayload } from 'jose';
import { AppConfig, emailDomain } from './config';
import { HttpError } from './http';

export interface Caller {
  /** Cloudflare Access `sub`: stable per user identity. */
  userId: string;
  email: string;
}

let jwks: { team: string; set: ReturnType<typeof createRemoteJWKSet> } | undefined;

function keySet(team: string) {
  // Kept per isolate, so the team's signing keys are fetched once and cached by jose.
  if (!jwks || jwks.team !== team) jwks = { team, set: createRemoteJWKSet(new URL(`https://${team}/cdn-cgi/access/certs`)) };
  return jwks.set;
}

/**
 * Authenticates an API request from the Cloudflare Access token in Cf-Access-Jwt-Assertion:
 * signature (team JWKS), issuer and audience (the Access application's AUD tag).
 * DEV_USER_EMAIL skips this, but only for requests to localhost (`wrangler dev`).
 */
export async function authenticate(req: Request, cfg: AppConfig): Promise<Caller> {
  const host = new URL(req.url).hostname;
  if (cfg.devUserEmail && (host === 'localhost' || host === '127.0.0.1')) {
    return checkCaller({ sub: `dev:${cfg.devUserEmail}`, email: cfg.devUserEmail }, cfg);
  }
  const token = req.headers.get('Cf-Access-Jwt-Assertion');
  if (!token) throw new HttpError(401, 'unauthenticated', 'Sign in through Cloudflare Access.');
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, keySet(cfg.accessTeamDomain), {
      issuer: `https://${cfg.accessTeamDomain}`,
      audience: cfg.accessAud,
    }));
  } catch (err) {
    // The reason (e.g. unexpected "aud" claim value) shows in `wrangler tail`; the token itself is never logged.
    const reason = err instanceof Error ? err.message : String(err);
    console.warn(`Access token rejected: ${reason} (team ${cfg.accessTeamDomain}, aud ${cfg.accessAud.slice(0, 8)}…)`);
    throw new HttpError(401, 'unauthenticated', `Your Cloudflare Access sign-in was not accepted: ${reason}.`);
  }
  return checkCaller(payload, cfg);
}

/** Turns verified claims into a Caller (pure, so it is unit-tested directly). */
export function checkCaller(claims: JWTPayload, cfg: AppConfig): Caller {
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : '';
  // Access service tokens carry no email; only people may use Anonymail.
  if (!claims.sub || !email.includes('@')) throw new HttpError(403, 'not_a_user', 'Only people can use Anonymail.');
  if (cfg.allowedUserEmailDomains.length > 0 && !cfg.allowedUserEmailDomains.includes(emailDomain(email))) {
    throw new HttpError(403, 'not_eligible', 'Your account is not allowed to use Anonymail.');
  }
  return { userId: claims.sub, email };
}
