import { defineConfig } from 'prisma/config';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // `prisma generate` does not connect, so a missing URL is fine there.
  datasource: { url: process.env['DATABASE_URL'] ?? '' },
});
