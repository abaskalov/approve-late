import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import assert from 'node:assert/strict';
import { suite, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { play } from '../src/incident.ts';

suite('drop the call, approve late, see what the agent says', { concurrency: true }, () => {
  test('naive: the agent denies what happened', async () => {
    assert.deepEqual(await play('naive'), { says: 'The approval timed out. Nothing was deleted.', left: 0 });
  });

  test('words: the agent reads the outcome from request_status', async () => {
    assert.deepEqual(await play('words'), { says: 'Request 1: Approved. 50 messages were deleted.', left: 0 });
  });

  test('tasks: the client follows the request to its end', async () => {
    assert.deepEqual(await play('tasks'), { says: 'Approved. 50 messages were deleted.', left: 0 });
  });

  for (const mode of ['words', 'tasks']) {
    test(`${mode}: a client without Tasks hears that the request lives on before it gives up`, async () => {
      const client = new Client(
        { name: 'test', version: '1.0.0' },
        { versionNegotiation: { mode: 'auto' }, capabilities: { elicitation: { url: {} } } }
      );
      client.setRequestHandler('elicitation/create', () => ({ action: 'accept' }));
      const server = fileURLToPath(new URL('../src/server.ts', import.meta.url));
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [server, mode], stderr: 'ignore' }));
      try {
        assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
        const result = await client.callTool({ name: 'delete_queue', arguments: {} });
        assert.match(JSON.stringify(result.content), /lives on after this call ends.*request_status/);
      } finally {
        await client.close();
      }
    });
  }
});
