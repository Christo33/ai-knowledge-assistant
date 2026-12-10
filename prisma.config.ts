import { PrismaPg } from '@prisma/adapter-pg';
import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';
import { defineConfig, env } from 'prisma/config';

if (existsSync('.env')) loadEnvFile();

export default defineConfig({
  schema: 'apps/api/prisma/schema.prisma',
  experimental: { adapter: true },
  engine: 'js',
  adapter: async () =>
    new PrismaPg({ connectionString: env('DATABASE_URL'), max: 5 }),
});
