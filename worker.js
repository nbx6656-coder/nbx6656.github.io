const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/gemini' && request.method === 'POST') {
      try {
        const apiKey = request.headers.get('x-goog-api-key') || '';
        const apiRevision = request.headers.get('Api-Revision') || '2026-05-20';
        const body = await request.text();

        const upstream = await fetch(GEMINI_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
            'Api-Revision': apiRevision
          },
          body
        });

        const respText = await upstream.text();
        return new Response(respText, {
          status: upstream.status,
          headers: {
            'Content-Type': 'application/json; charset=utf-8'
          }
        });
      } catch (err) {
        return new Response(
          JSON.stringify({ error: { message: `Worker Proxy error: ${err?.message || err}` } }),
          {
            status: 502,
            headers: { 'Content-Type': 'application/json; charset=utf-8' }
          }
        );
      }
    }

    return env.ASSETS.fetch(request);
  }
};
