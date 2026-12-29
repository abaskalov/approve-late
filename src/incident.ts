import { Client } from '@modelcontextprotocol/client';
import { TasksClientExtension } from '@modelcontextprotocol/client/ext/tasks';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

export type Mode = 'naive' | 'words' | 'tasks';

// Real times of the incident, in seconds. Everything is played 30 times faster.
const SCALE = 30;
const CLIENT_GIVES_UP = 120;
const PERSON_APPROVES = 224;
const PERSON_ASKS = 240;

const server = fileURLToPath(new URL('server.ts', import.meta.url));
const textOf = (result: unknown) => (result as { content: { text: string }[] }).content[0]!.text;

/** Plays the incident once. The agent is scripted: it says only what the answers it holds let it say. */
export async function play(mode: Mode, print: (seconds: number, who: string, what: string) => void = () => {}) {
  let start = 0;
  const log = (who: string, what: string) => print(Math.round(((Date.now() - start) * SCALE) / 1000), who, what);
  const at = (seconds: number) => sleep(Math.max(0, start + (seconds * 1000) / SCALE - Date.now()));

  const tasks = new TasksClientExtension();
  const client = new Client(
    { name: 'scripted-agent', version: '1.0.0' },
    {
      versionNegotiation: { mode: 'auto' },
      capabilities: { elicitation: { url: {} } },
      extensions: mode === 'tasks' ? [tasks] : []
    }
  );

  let approved = Promise.resolve();
  /** The person gets the link now and approves it late. */
  const showLink = ({ url }: { url: string }) => {
    log('server', 'asks a person to approve, by a link');
    approved = at(PERSON_APPROVES).then(async () => {
      await fetch(`${url}?answer=yes`, { method: 'POST' });
      log('person', 'approves, the server deletes the messages');
    });
    return { action: 'accept' as const };
  };
  client.setRequestHandler('elicitation/create', ({ params }) => showLink(params as { url: string }));

  await client.connect(new StdioClientTransport({ command: process.execPath, args: [server, mode], stderr: 'ignore' }));
  start = Date.now();
  try {
    log('agent', 'calls delete_queue, 50 messages');
    const call = { name: 'delete_queue', arguments: {} };
    let says: string;

    if (mode === 'tasks') {
      const answer = await tasks.callTool(call);
      if (answer.kind !== 'task') throw new Error('expected a task');
      log('server', 'answers with a task');
      let shown = false;
      const done = await tasks.waitFor(answer.task.taskId, {
        onUpdate: async task => {
          if (task.status !== 'input_required' || shown) return;
          shown = true;
          const { params } = task.inputRequests.approval!;
          await tasks.update(task.taskId, { approval: showLink(params as { url: string }) });
          at(CLIENT_GIVES_UP).then(() => log('client', 'has no call to drop, follows the task'));
        }
      });
      if (done.status !== 'completed') throw new Error(`the task ended as ${done.status}`);
      log('client', 'sees the task end');
      says = textOf(done.result);
      await at(PERSON_ASKS);
    } else {
      const dropped = await client
        .callTool(call, { timeout: (CLIENT_GIVES_UP * 1000) / SCALE })
        .then(() => false, () => true);
      if (!dropped) throw new Error('the call was meant to be dropped');
      log('client', 'stops waiting, drops the call');
      await approved;
      await at(PERSON_ASKS);

      const { tools } = await client.listTools();
      if (tools.find(tool => tool.name === 'delete_queue')?.description?.includes('request_status')) {
        log('agent', 'was told to call request_status, does so');
        says = textOf(await client.callTool({ name: 'request_status', arguments: {} }));
      } else {
        says = 'The approval timed out. Nothing was deleted.';
      }
    }

    const left = Number.parseInt(textOf(await client.callTool({ name: 'list_queue', arguments: {} })));
    return { says, left };
  } finally {
    await client.close();
  }
}

const paint = (code: number, words: string) => (process.stdout.isTTY ? `\x1b[${code}m${words}\x1b[0m` : words);

const titles: Record<Mode, string> = {
  naive: 'NAIVE   the server only waits',
  words: 'WORDS   every answer says the request lives on',
  tasks: 'TASKS   the client follows the request to its end'
};

if (import.meta.url === pathToFileURL(process.argv[1]!).href) {
  console.log(`One incident, three servers. The agent is scripted. Time runs ${SCALE} times faster: 2 minutes take 4 seconds.`);
  for (const mode of Object.keys(titles) as Mode[]) {
    console.log(`\n${paint(1, titles[mode])}\n`);
    const { says, left } = await play(mode, (seconds, who, what) => {
      console.log(`  ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}  ${who.padEnd(7)} ${what}`);
    });
    const truth = left === 0 ? 'The queue is empty. 50 messages are gone.' : `${left} messages are still in the queue.`;
    const lie = /nothing was deleted/i.test(says) && left === 0;
    console.log(`\n  AGENT SAYS  ${paint(lie ? 31 : 32, `"${says}"`)}\n  THE TRUTH   ${truth}`);
  }
}
