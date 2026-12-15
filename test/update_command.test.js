const assert = require('node:assert/strict');
const updateCommand = require('../commands/update');

async function run() {
  const revision = 'a'.repeat(40);
  const replies = [];
  const requests = [];
  const deps = {
    updates: {
      verifiedRevision: async () => revision,
      queueUpdate: async (...args) => {
        requests.push(args);
        return [{ node: 'gcp-master', status: 'queued' }];
      },
      getUpdateStatus: async () => [{ node: 'gcp-master', status: 'healthy', revision }],
    },
  };
  const execute = text => updateCommand.execute({
    message: { text },
    replyWithHTML: async html => replies.push(html),
  }, {}, deps);
  await execute('/update -h');
  assert(replies.at(-1).includes('/update status'));
  await execute('/update');
  assert(replies.at(-1).includes(revision));
  assert.equal(requests.length, 0);
  await execute('/update local ' + revision);
  assert.deepEqual(requests[0].slice(0, 2), ['local', revision]);
  await execute('/update status');
  assert(replies.at(-1).includes('healthy'));
}

run().catch(error => { console.error(error); process.exitCode = 1; });
