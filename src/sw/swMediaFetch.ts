export const buildAuthenticatedMediaRequestInit = (
  request: Request,
  token: string
): RequestInit => {
  const headers = new Headers(request.headers);
  headers.set('Authorization', `Bearer ${token}`);
  // The HTTP cache is not account-scoped; only the avatar bucket may reuse these bytes.
  const cache = 'no-store';

  if (request.mode === 'no-cors') {
    return {
      method: request.method,
      headers,
      mode: 'cors',
      credentials: 'same-origin',
      cache,
      redirect: request.redirect,
      referrer: request.referrer,
      referrerPolicy: request.referrerPolicy,
      integrity: request.integrity,
      keepalive: request.keepalive,
    };
  }

  return { headers, cache };
};
