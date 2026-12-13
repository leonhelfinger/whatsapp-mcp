import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type express from 'express';
import { createApiKeyMiddleware, isAuthorizedRequest } from '../src/middleware/auth.js';

function mockRequest(opts: {
  method?: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
}): express.Request {
  return {
    method: opts.method || 'GET',
    headers: opts.headers || {},
    query: opts.query || {},
  } as unknown as express.Request;
}

describe('middleware/auth', () => {
  it('allows all requests when API_KEY is empty', () => {
    const req = mockRequest({});
    assert.equal(isAuthorizedRequest(req, ''), true);

    let calledNext = false;
    createApiKeyMiddleware('')(req, {} as express.Response, () => {
      calledNext = true;
    });
    assert.equal(calledNext, true);
  });

  it('rejects missing or invalid API key with 401 when configured', () => {
    const secret = 'super-secret-token-123';
    const mw = createApiKeyMiddleware(secret);

    let statusCode = 0;
    let body: unknown = null;
    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: unknown) {
        body = payload;
        return this;
      },
    } as unknown as express.Response;

    mw(mockRequest({ headers: { authorization: 'Bearer wrong' } }), res, () => {
      assert.fail('next() should not be called');
    });

    assert.equal(statusCode, 401);
    assert.deepEqual(body, { error: 'Unauthorized' });
  });

  it('accepts Bearer token, X-API-Key header, and query api_key', () => {
    const secret = 'my-test-key';
    assert.equal(
      isAuthorizedRequest(mockRequest({ headers: { authorization: 'Bearer my-test-key' } }), secret),
      true
    );
    assert.equal(
      isAuthorizedRequest(mockRequest({ headers: { 'x-api-key': 'my-test-key' } }), secret),
      true
    );
    assert.equal(
      isAuthorizedRequest(mockRequest({ query: { api_key: 'my-test-key' } }), secret),
      true
    );
  });
});
