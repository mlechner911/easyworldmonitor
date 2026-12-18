import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const redisUrl = pathToFileURL(resolve(root, 'server/_shared/redis.ts')).href;

test('native Redis cache reads and writes share a client across bundled handlers', async () => {
  const script = `
    import assert from 'node:assert/strict';
    for (const key of ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN', 'VERCEL_ENV', 'VERCEL_GIT_COMMIT_SHA', 'LOCAL_API_MODE']) {
      delete process.env[key];
    }
    process.env.REDIS_URL = 'redis://localhost:6379';
    const redis = await import(${JSON.stringify(redisUrl)} + '?native-test-a');
    const otherBundle = await import(${JSON.stringify(redisUrl)} + '?native-test-b');
    const calls = [];
    let connectCount = 0;
    redis.__setDirectRedisClientFactoryForTests((url) => {
      assert.equal(url, 'redis://localhost:6379');
      return {
        connect: async () => { connectCount += 1; },
        get: async (key) => {
          calls.push(['GET', key]);
          return JSON.stringify({ _seed: { fetchedAt: 1 }, data: { key } });
        },
        set: async (key, value, options) => {
          calls.push(['SET', key, value, options]);
          return 'OK';
        },
        del: async (key) => {
          calls.push(['DEL', key]);
          return 1;
        },
      };
    });
    globalThis.fetch = async () => {
      throw new Error('native Redis mode must not use fetch');
    };

    try {
      assert.equal(redis.isRedisConfigured(), true);
      assert.deepEqual(await redis.readCachedJson('cache:read'), {
        status: 'hit',
        value: { key: 'cache:read' },
      });
      assert.deepEqual(await otherBundle.readCachedJson('cache:second'), {
        status: 'hit',
        value: { key: 'cache:second' },
      });
      assert.equal(await redis.setCachedJson('cache:write', { value: 1 }, 60), true);
      assert.equal(await redis.setCachedJsonIfAbsent('cache:once', { value: 2 }, 30), true);
      await otherBundle.deleteRedisKey('cache:delete');

      assert.equal(connectCount, 1);
      assert.deepEqual(calls, [
        ['GET', 'cache:read'],
        ['GET', 'cache:second'],
        ['SET', 'cache:write', '{"value":1}', { EX: 60 }],
        ['SET', 'cache:once', '{"value":2}', { EX: 30, NX: true }],
        ['DEL', 'cache:delete'],
      ]);
    } finally {
      redis.__setDirectRedisClientFactoryForTests();
    }
  `;
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '--eval', script],
    { cwd: root, encoding: 'utf8', timeout: 15_000 },
  );
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});
