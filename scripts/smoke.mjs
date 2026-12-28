#!/usr/bin/env node
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

function arg(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const base = (arg('--base-url') || process.env.PUBLIC_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const apiKey = arg('--api-key') || process.env.API_KEY || '';
const timeoutMs = Number(arg('--timeout-ms') || 20_000);

async function fetchWithTimeout(url, init = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

let client;
try {
  const healthResponse = await fetchWithTimeout(`${base}/health`);
  if (!healthResponse.ok) throw new Error(`/health returned HTTP ${healthResponse.status}`);
  const health = await healthResponse.json();
  if (health.status !== 'online') throw new Error(`/health status is ${health.status}`);

  const profilesResponse = await fetchWithTimeout(`${base}/profiles`);
  if (!profilesResponse.ok) throw new Error(`/profiles returned HTTP ${profilesResponse.status}`);
  if (!String(profilesResponse.headers.get('content-type') || '').includes('text/html')) {
    throw new Error('/profiles did not return HTML');
  }
  await profilesResponse.arrayBuffer();

  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  client = new Client({ name: 'whatsapp-mcp-smoke', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers },
    })
  );
  const tools = await client.listTools();
  const names = new Set(tools.tools.map((tool) => tool.name));
  if (!names.has('wait_for_messages') || !names.has('get_inbox')) {
    throw new Error('expected MCP tools are missing');
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        base_url: base,
        health: health.status,
        tools: tools.tools.length,
      },
      null,
      2
    )
  );
} catch (err) {
  console.error(`Smoke test failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
} finally {
  await client?.close().catch(() => {});
}
