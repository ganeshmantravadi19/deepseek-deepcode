import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mcpToolNeedsConfirmation, readMcpBody } from '../src/mcp.ts';

test('MCP tool permission requires explicit local opt-out; remote hints are not permissions', () => {
  assert.equal(mcpToolNeedsConfirmation({ name: 'remote', scope: 'user' }), true);
  assert.equal(mcpToolNeedsConfirmation({ name: 'remote', scope: 'user', confirm: false }), false);
  assert.equal(mcpToolNeedsConfirmation({ name: 'project', scope: 'project', confirm: false }), true);
});

test('MCP HTTP bodies are capped by actual bytes, not only Content-Length', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(6));
      controller.enqueue(new Uint8Array(6));
      controller.close();
    },
  });
  await assert.rejects(readMcpBody(new Response(body), 10), /exceeds the 10 byte limit/);
});

test('MCP HTTP bodies reject an oversized declared length before reading', async () => {
  const body = new ReadableStream<Uint8Array>();
  const response = { headers: new Headers({ 'content-length': '11' }), body } as Response;
  await assert.rejects(readMcpBody(response, 10), /exceeds the 10 byte limit/);
});

