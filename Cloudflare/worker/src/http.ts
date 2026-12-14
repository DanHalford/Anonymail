export class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
  }
}

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

/** Maps HttpError to the API's error shape and hides internal errors. */
export function errorResponse(err: unknown): Response {
  if (err instanceof HttpError) {
    if (err.status >= 500) console.warn(`${err.code}: ${err.message}`);
    return json(err.status, { error: err.code, message: err.message });
  }
  console.error('Unhandled error', err);
  return json(500, { error: 'internal_error', message: 'Unexpected error. Try again later.' });
}

export async function readJson<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be JSON.');
  }
}
