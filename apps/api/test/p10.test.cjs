const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { test } = require('node:test');
const {
  AjvJsonSchemaValidator,
} = require('@modelcontextprotocol/sdk/validation/ajv');
const {
  pinnedFetch,
  publicAddress,
} = require('../dist/mcp-client/pinned-http');
const { readServers } = require('../dist/mcp-client/mcp-client.config');
const { remoteValidator } = require('../dist/mcp-client/remote-schema');
const { TavilyProvider } = require('../dist/research/search-provider');
const { ResearchService } = require('../dist/research/research.service');
const { LlmLimits } = require('../dist/llm/llm-limits');
const { validateAnswer } = require('../dist/rag/rag-output');

const key = 'fixture-secret';
const deadline = () => AbortSignal.timeout(2000);

test('address validation rejects internal, reserved, and mapped networks and every DNS answer is checked', async () => {
  for (const ip of [
    '127.0.0.1',
    '169.254.169.254',
    '100.100.100.200',
    '168.63.129.16',
    '192.0.0.192',
    '224.0.0.1',
    '::1',
    '::ffff:10.0.0.1',
    '::ffff:8.8.8.8',
    'fe80::1',
    'fc00::1',
    '64:ff9b::a9fe:a9fe',
    '2002:a00::1',
    '2001:db8::1',
    '3fff::1',
  ])
    assert.equal(publicAddress(ip), false, ip);
  assert.equal(publicAddress('8.8.8.8'), true);
  assert.equal(publicAddress('2606:4700::1111'), true);
  const target = new URL('https://fixture.example/mcp');
  const fetcher = pinnedFetch(target, false, async () => [
    { address: '8.8.8.8', family: 4 },
    { address: '127.0.0.1', family: 4 },
  ]);
  await assert.rejects(fetcher(target), /destination denied/);
  await assert.rejects(
    fetcher('https://other.example/mcp'),
    /destination denied/,
  );
});

test('HTTP pins its address after resolution and never follows redirects or leaks headers', async (t) => {
  let requests = 0;
  const server = createServer((request, response) => {
    requests++;
    assert.equal(
      request.headers.host,
      'fixture.local:' + server.address().port,
    );
    assert.equal(request.headers['x-api-key'], key);
    response.writeHead(307, { Location: '/different' });
    response.end();
  });
  t.after(() => server.close());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let dns = 0;
  const url = new URL('http://fixture.local:' + server.address().port + '/mcp');
  const fetcher = pinnedFetch(url, true, async () => [
    {
      address: ++dns === 1 ? '127.0.0.1' : '127.0.0.2',
      family: 4,
    },
  ]);
  const init = { method: 'POST', headers: { 'X-API-Key': key } };
  await assert.rejects(fetcher(url, init), /response denied/);
  await assert.rejects(fetcher(url, init), /destination denied/);
  assert.equal(dns, 2);
  assert.equal(requests, 1);
});

test('approved configuration rejects unsafe destinations, collisions, write approvals and bad schemas', () => {
  assert.deepEqual(readServers({ MCP_CLIENT_SERVERS_JSON: 'broken' }), []);
  const config = {
    id: 'fixture',
    collectionId: '1f8894d6-972d-6137-83a1-01b72900188f',
    transport: 'http',
    url: 'http://127.0.0.1:4202/mcp',
    localDevelopment: true,
    tools: [{ name: 'foo-bar', access: 'read', description: 'fixture' }],
  };
  const read = (server) =>
    readServers({
      MCP_CLIENT_ENABLED: 'true',
      MCP_CLIENT_SERVERS_JSON: JSON.stringify([server]),
    });
  assert.equal(read(config).length, 1);
  for (const change of [
    { url: 'http://[::ffff:127.0.0.1]/mcp' },
    { url: 'http://127.0.0.1:4202/mcp?key=token' },
    { url: 'http://fixture.example/mcp', localDevelopment: false },
    { tools: [{ ...config.tools[0], access: 'write' }] },
    { tools: [...config.tools, { ...config.tools[0], name: 'foo_bar' }] },
  ]) {
    assert.throws(() => read({ ...config, ...change }), /Invalid approved/);
  }
  const validator = new AjvJsonSchemaValidator();
  for (const schema of [
    { type: 'object', $ref: 'https://example.test/schema' },
    { type: 'object', properties: { a: { type: 'string', pattern: '(a+)+' } } },
    { type: 'string' },
  ])
    assert.throws(() => remoteValidator(validator, schema));
  const input = remoteValidator(
    validator,
    { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] },
    true,
  );
  assert.equal(input({ a: 1 }).valid, true);
  assert.equal(input({ a: '1' }).valid, false);
  assert.equal(input({ a: 1, collectionId: 'foreign' }).valid, false);
});

test('Tavily receives only the approved query and returns deduplicated bounded snippet citations', async () => {
  const provider = new TavilyProvider(key, async (url, init) => {
    assert.equal(url, 'https://api.tavily.com/search');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers.Authorization, 'Bearer ' + key);
    assert.deepEqual(JSON.parse(init.body), {
      query: 'public fixture',
      max_results: 5,
      search_depth: 'basic',
      auto_parameters: false,
      include_answer: false,
      include_raw_content: false,
    });
    return Response.json({
      results: [
        {
          title: 'Fixture',
          content: 'Known excerpt',
          url: 'https://EXAMPLE.net#section',
          published_date: '2025-01-01',
        },
        {
          title: 'Duplicate',
          content: 'duplicate',
          url: 'https://example.net/',
        },
        { title: 'Unsafe', content: 'unsafe', url: 'javascript:alert(1)' },
      ],
    });
  });
  const [source, ...extras] = await provider.search(
    'public fixture',
    5,
    deadline(),
  );
  assert.equal(extras.length, 0);
  assert.equal(source.url, 'https://example.net/');
  assert.equal(source.publishedAt, '2025-01-01');
  assert.match(source.retrievedAt, /^20\d{2}-/);
  const citation = { sourceId: 's_fixture', url: source.url };
  const evidence = [{ citation, excerpt: source.snippet }];
  const generate = (text, reference) =>
    JSON.stringify({
      status: 'answered',
      claims: [{ text, evidence: [reference] }],
    });
  const valid = { sourceId: 's_fixture', quote: 'Known excerpt' };
  assert.deepEqual(
    validateAnswer(generate('Known excerpt', valid), evidence, [], true)
      .citations,
    [citation],
  );
  for (const json of [
    generate('https://invented.example', valid),
    generate('Known excerpt', { ...valid, sourceId: 's_fake' }),
    generate('Known excerpt', { ...valid, url: 'https://invented.example' }),
  ])
    assert.throws(() => validateAnswer(json, evidence, [], true));
});

test('research retries a transient response once, respects Retry-After and caps rate and daily attempts', async () => {
  let calls = 0;
  const provider = new TavilyProvider(key, async () =>
    ++calls === 1
      ? new Response(null, { status: 503 })
      : Response.json({ results: [] }),
  );
  const service = new ResearchService({ active: () => provider });
  assert.deepEqual(await service.search('public fixture', deadline()), []);
  assert.equal(calls, 2);
  for (let i = 0; i < 3; i++)
    await service.search('public fixture', deadline());
  await assert.rejects(service.search('public fixture', deadline()), {
    code: 'rate_limit',
  });
  for (const [status, retry] of [
    [401, '0'],
    [429, '10'],
  ]) {
    let attempts = 0;
    const blocked = new TavilyProvider(key, async () => {
      attempts++;
      return new Response(null, { status, headers: { 'Retry-After': retry } });
    });
    await assert.rejects(
      new ResearchService({ active: () => blocked }).search(
        'query',
        deadline(),
      ),
    );
    assert.equal(attempts, 1);
  }
  const limits = new LlmLimits(25);
  for (let i = 0; i < 25; i++) limits.recordAttempt(i * 60_001);
  assert.throws(() => limits.recordAttempt(25 * 60_001), {
    code: 'rate_limit',
  });
  await assert.rejects(
    new ResearchService({ active: () => undefined }).search(
      'query',
      deadline(),
    ),
    { code: 'research_unavailable' },
  );
});

test('research cancellation reaches the provider without retry', async () => {
  const abort = new AbortController();
  let calls = 0;
  const provider = new TavilyProvider(key, async (_url, { signal }) => {
    calls++;
    queueMicrotask(() => abort.abort());
    return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), {
        once: true,
      }),
    );
  });
  await assert.rejects(
    new ResearchService({ active: () => provider }).search(
      'query',
      abort.signal,
    ),
    { code: 'tool_timeout' },
  );
  assert.equal(calls, 1);
});
