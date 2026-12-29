import type { CallToolResult, InputRequiredResult } from '@modelcontextprotocol/server';
import { inputRequired, inputResponse, McpServer } from '@modelcontextprotocol/server';
import type { TaskHandle } from '@modelcontextprotocol/server/ext/tasks';
import { declaresTasksExtension, InMemoryTaskStore, TasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Approval } from './mail.ts';
import { openMailServer } from './mail.ts';

const mode = process.argv[2];
if (mode !== 'naive' && mode !== 'words' && mode !== 'tasks') {
  console.error('usage: node src/server.ts naive|words|tasks');
  process.exit(1);
}

// Shorter than the wait of any client we know, so that the words arrive before the client gives up.
const ANSWER_WITHIN_MS = 20_000;

const mail = await openMailServer();
const store = new InMemoryTaskStore();
const tasks = new TasksExtension(store, { defaultPollIntervalMs: 500 });

const text = (words: string): CallToolResult => ({ content: [{ type: 'text', text: words }] });

const outcome = ({ status, deleted }: Approval) =>
  status === 'approved' ? `Approved. ${deleted} messages were deleted.` : 'Declined. Nothing was deleted.';

const livesOn =
  "Waiting for a person's approval. The request lives on after this call ends: " +
  'once approved, the messages are deleted even if nobody is waiting for the answer. ' +
  'Call request_status before you say what happened, and before you ask again.';

/** Fix 2: the call returns a task at once, and the client follows it for as long as the person takes. */
async function followToTheEnd(task: TaskHandle, approval: Approval) {
  const answers = await task.requireInput({
    approval: inputRequired.elicitUrl({ message: 'Approve deleting all queued mail.', url: approval.link })
  });
  if (answers.approval?.action === 'decline') approval.decide(false);
  await task.status('waiting for approval');
  await approval.decided;
  await task.complete(text(outcome(approval)));
}

function buildServer() {
  const server = new McpServer({ name: 'mail-queue', version: '1.0.0' }, { extensions: mode === 'tasks' ? [tasks] : [] });

  server.registerTool('list_queue', { description: 'List the messages in the mail queue.' }, () =>
    text(`${mail.queue.length} messages in the queue. ${mail.queue.join(', ')}`)
  );

  server.registerTool(
    'delete_queue',
    {
      description:
        'Delete all messages in the mail queue. A person approves it by a link.' +
        (mode === 'naive'
          ? ''
          : ' The request lives on if this call ends early: call request_status before you say what happened, and before you ask again.')
    },
    async (ctx): Promise<CallToolResult | InputRequiredResult> => {
      const asked = mail.approvals.get(ctx.mcpReq.requestState<string>() ?? '');

      if (!asked) {
        const approval = mail.askToDeleteAll();
        if (mode === 'tasks' && declaresTasksExtension(ctx)) {
          const task = await tasks.create(ctx, { ttlMs: 3_600_000 });
          followToTheEnd(store.handle(task.taskId), approval).catch(error => console.error(error));
          return task;
        }
        // Some clients show this to the person alone, so it cannot be the only place that says it.
        const message =
          'Approve deleting all queued mail.' +
          (mode === 'naive' ? '' : ' The request lives on if the chat stops waiting: request_status tells the agent what became of it.');
        return inputRequired({
          inputRequests: { approval: inputRequired.elicitUrl({ message, url: approval.link }) },
          requestState: approval.id
        });
      }

      const answer = inputResponse(ctx.mcpReq.inputResponses, 'approval');
      if (answer.kind === 'elicit' && answer.action === 'decline') asked.decide(false);

      if (mode === 'naive') {
        // The incident: the call may be gone by the time the person approves, and the deletion runs all the same.
        await asked.decided;
        return text(outcome(asked));
      }

      // Fix 1: answer while the client still listens, and say that the request lives on.
      await Promise.race([asked.decided, sleep(ANSWER_WITHIN_MS, undefined, { ref: false })]);
      return text(asked.status === 'waiting for approval' ? livesOn : outcome(asked));
    }
  );

  if (mode !== 'naive') {
    // Takes no id: a call that was dropped never gave the agent one.
    server.registerTool('request_status', { description: 'What became of the deletion requests.' }, () => {
      const requests = [...mail.approvals.values()].map(
        (request, i) => `Request ${i + 1}: ${request.status === 'waiting for approval' ? livesOn : outcome(request)}`
      );
      return text(requests.join('\n') || 'Nobody has asked to delete anything yet.');
    });
  }

  server.server.onclose = mail.close;
  return server;
}

serveStdio(buildServer);
