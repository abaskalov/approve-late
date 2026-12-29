import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Status = 'waiting for approval' | 'approved' | 'declined';
export type Approval = { id: string; link: string; status: Status; deleted: number; decided: Promise<void>; decide(yes: boolean): void };

/** The mail queue and the page where a person approves its deletion. Nothing here knows about MCP. */
export async function openMailServer() {
  const queue = Array.from({ length: 50 }, (_, i) => `newsletter-${String(i + 1).padStart(2, '0')}`);
  const approvals = new Map<string, Approval>();

  const web = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://localhost');
    const approval = approvals.get(pathname.slice(1));
    if (!approval) return void res.writeHead(404).end('No such request');
    if (req.method === 'POST') approval.decide(searchParams.get('answer') === 'yes');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(page(approval, queue.length));
  });
  await new Promise<void>(resolve => web.listen(0, '127.0.0.1', resolve));
  const { port } = web.address() as AddressInfo;

  function askToDeleteAll(): Approval {
    const { promise: decided, resolve } = Promise.withResolvers<void>();
    const id = randomUUID();
    const approval: Approval = {
      id,
      link: `http://127.0.0.1:${port}/${id}`,
      status: 'waiting for approval',
      deleted: 0,
      decided,
      decide(yes) {
        if (approval.status !== 'waiting for approval') return;
        approval.status = yes ? 'approved' : 'declined';
        if (yes) approval.deleted = queue.splice(0).length;
        resolve();
      }
    };
    approvals.set(id, approval);
    console.error(`approval link: ${approval.link}`);
    return approval;
  }

  return { queue, approvals, askToDeleteAll, close: () => web.close() };
}

const page = ({ status, deleted }: Approval, queued: number) => `<!doctype html>
<meta name="viewport" content="width=device-width">
<title>Approve</title>
<style>body{font:20px system-ui;max-width:30rem;margin:15vh auto;padding:0 1rem}button{font:inherit;padding:.6rem 1.4rem;margin-right:.5rem}</style>
${
  status === 'waiting for approval'
    ? `<h1>Delete ${queued} messages?</h1><p>An agent asks to empty the mail queue.</p>
<form method="post"><button formaction="?answer=yes">Delete</button><button formaction="?answer=no">Decline</button></form>`
    : status === 'approved'
      ? `<h1>${deleted} messages deleted</h1>`
      : '<h1>Declined, nothing deleted</h1>'
}`;
