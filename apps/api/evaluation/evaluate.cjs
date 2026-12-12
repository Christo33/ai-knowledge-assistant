const { setTimeout: wait } = require('node:timers/promises');

async function main() {
  const [command, collection, id] = process.argv.slice(2);
  const uuid = /^[a-f0-9-]{36}$/i;
  const token = process.env.EVALUATION_ACCESS_TOKEN;
  const port = Number(process.env.API_PORT ?? 4200);
  if (
    !['advance', 'report', 'markdown'].includes(command) ||
    !uuid.test(collection) ||
    !uuid.test(id) ||
    !token ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error(
      'Expected advance|report|markdown COLLECTION_ID RUN_ID and EVALUATION_ACCESS_TOKEN',
    );
  const endpoint =
    'http://127.0.0.1:' +
    port +
    '/api/evaluations/' +
    collection +
    '/runs/' +
    id;
  const deadline = Date.now() + 600_000;
  async function request(path, method) {
    const response = await fetch(endpoint + '/' + path, {
      method,
      redirect: 'error',
      headers: { authorization: 'Bearer ' + token },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok)
      throw new Error('Evaluation API returned HTTP ' + response.status);
    return response;
  }
  if (command === 'advance') {
    for (let attempt = 0; attempt < 140 && Date.now() < deadline; attempt++) {
      const progress = await (await request('advance', 'POST')).json();
      if (!['queued', 'running'].includes(progress.status)) break;
      if (progress.retryAt)
        await wait(
          Math.min(
            65_000,
            Math.max(1000, Date.parse(progress.retryAt) - Date.now()),
          ),
        );
    }
  }
  const report = await request(
    command === 'markdown' ? 'report.md' : 'report',
    'GET',
  );
  const body = await report.text();
  console.log(body);
  if (command === 'advance' && JSON.parse(body).acceptance.local !== 'PASS')
    process.exitCode = 2;
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
