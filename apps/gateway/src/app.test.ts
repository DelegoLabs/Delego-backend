import request from 'supertest';
import app from './app';

describe('gateway app', () => {
  describe('security headers', () => {
    it('serves /health with the security headers set', async () => {
      const res = await request(app).get('/health');

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'ok' });
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-frame-options']).toBe('SAMEORIGIN');
    });

    it('sets HSTS for one year with subdomains and preload', async () => {
      const res = await request(app).get('/health');
      const hsts = res.headers['strict-transport-security'];

      expect(hsts).toContain('max-age=31536000');
      expect(hsts).toContain('includeSubDomains');
      expect(hsts).toContain('preload');
    });

    it('sets a strict Content-Security-Policy', async () => {
      const res = await request(app).get('/health');
      const csp = res.headers['content-security-policy'];

      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("frame-ancestors 'self'");
    });

    it('does not leak the X-Powered-By header', async () => {
      const res = await request(app).get('/health');
      expect(res.headers['x-powered-by']).toBeUndefined();
    });
  });

  // The app registers no CORS middleware, so browsers must keep blocking
  // cross-origin reads: no response may grant access to another origin.
  describe('CORS', () => {
    it('does not grant access to a cross-origin request', async () => {
      const res = await request(app).get('/health').set('Origin', 'https://evil.example');

      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
      expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
    });

    it('does not approve a preflight request', async () => {
      const res = await request(app)
        .options('/health')
        .set('Origin', 'https://evil.example')
        .set('Access-Control-Request-Method', 'POST');

      expect(res.headers['access-control-allow-origin']).toBeUndefined();
      expect(res.headers['access-control-allow-methods']).toBeUndefined();
    });
  });

  describe('unknown routes', () => {
    it('responds 404 and keeps the security headers', async () => {
      const res = await request(app).get('/does-not-exist');

      expect(res.status).toBe(404);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['strict-transport-security']).toContain('max-age=31536000');
      expect(res.headers['content-security-policy']).toContain('default-src');
      expect(res.headers['x-powered-by']).toBeUndefined();
    });

    it('responds 404 to an unsupported method on a known path', async () => {
      const res = await request(app).post('/health');
      expect(res.status).toBe(404);
    });

    it('escapes the requested path in the error body', async () => {
      const res = await request(app).get('/<script>alert(1)</script>');

      expect(res.status).toBe(404);
      expect(res.text).not.toContain('<script>');
    });
  });
});
