import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto'

/**
 * Banco Postgres em memória (PGlite) com todas as migrations aplicadas,
 * para testar as funções SQL de verdade, sem tocar no banco de produção.
 *
 * O Supabase cria sozinho os schemas `auth` e `storage` e os papéis
 * `anon`, `authenticated` e `service_role`. Aqui eles são simulados só no
 * que as migrations usam.
 */
const STUBS_SUPABASE = `
  create role anon;
  create role authenticated;
  create role service_role;

  create schema auth;
  create table auth.users (id uuid primary key, email text);
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
  $$;

  create schema storage;
  create table storage.buckets (
    id text primary key, name text, public boolean,
    file_size_limit bigint, allowed_mime_types text[]
  );
  create table storage.objects (
    id uuid primary key default gen_random_uuid(), bucket_id text, name text, owner uuid
  );
  alter table storage.objects enable row level security;
  create function storage.foldername(name text) returns text[] language sql immutable as $$
    select string_to_array(name, '/')
  $$;
`

const PASTA_MIGRATIONS = path.resolve(__dirname, '../migrations')

export async function criarBanco(): Promise<PGlite> {
  const db = await PGlite.create({ extensions: { pgcrypto } })
  await db.exec(STUBS_SUPABASE)

  const arquivos = readdirSync(PASTA_MIGRATIONS)
    .filter((f) => f.endsWith('.sql'))
    .sort()

  for (const arquivo of arquivos) {
    try {
      await db.exec(readFileSync(path.join(PASTA_MIGRATIONS, arquivo), 'utf-8'))
    } catch (err) {
      throw new Error(`Falha ao aplicar ${arquivo}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  return db
}
