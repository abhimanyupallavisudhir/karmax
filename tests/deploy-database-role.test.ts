import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const deployDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'deploy');
const read = (name: string) => fs.readFileSync(path.join(deployDir, name), 'utf8');
const roleSql = read('postgres/karmax-role.sql');

type Service = { environment?: Record<string, string>; secrets?: string[]; depends_on?: Record<string, { condition: string }>;
  entrypoint?: string[]; volumes?: string[]; image?: string };
const turnkey = parse(read('compose.turnkey.yml')) as { services: Record<string, Service>; secrets: Record<string, { file?: string; environment?: string }>;
  volumes: Record<string, unknown> };

// The turnkey app used to connect as `temporal`, the cluster's bootstrap
// superuser: a compromised app could read every Temporal history, create
// roles and run programs as the database server (CI-7).
describe('turnkey PostgreSQL credentials', () => {
  const app = turnkey.services.app!;
  const job = turnkey.services['karmax-database']!;

  // An update runs the installed release's deploy/karmax, which cannot know
  // a host secret file this release adds, and Compose refuses to mount a
  // missing one. So the role job generates the app's URL into a volume.
  it('gives the app its own database URL from the role job, never the superuser password', () => {
    expect(app.environment?.KARMAX_DATABASE_URL).toBeUndefined();
    expect(app.environment?.KARMAX_DATABASE_URL_FILE).toBe('/run/karmax-database/database_url');
    expect(app.volumes).toContain('karmax_database:/run/karmax-database:ro');
    expect(app.secrets).not.toContain('database_url');
    expect(app.secrets).not.toContain('postgres_password');
    expect(Object.keys(turnkey.secrets).sort()).toEqual(['auth_secret', 'cloudflare_dns_api_token', 'pg_backup_access_key_id',
      'pg_backup_public_key', 'pg_backup_secret_access_key', 'postgres_password', 's3_access_key_id', 's3_secret_access_key', 'vault_key',
      'world_ref_key']);
    expect(Object.keys(turnkey.volumes)).toContain('karmax_database');
    expect(JSON.stringify(app)).not.toContain('POSTGRES_PASSWORD');
  });

  it('creates the role after Temporal creates the karmax database, and before the app starts', () => {
    expect(job.image).toBe('postgres:${POSTGRES_VERSION:-16}');
    expect(job.depends_on?.['temporal-schema']?.condition).toBe('service_completed_successfully');
    expect(app.depends_on?.['karmax-database']?.condition).toBe('service_completed_successfully');
    expect(job.environment?.PGUSER).toBe('temporal');
    expect(job.secrets).toBeUndefined();
    expect(job.volumes).toContain('karmax_database:/run/karmax-database');
    expect(job.entrypoint).toEqual(['/bin/sh', '/scripts/karmax-role.sh']);
  });
});

describe('deploy/postgres/karmax-role.sh', () => {
  /** Run the script with a `psql` stub that records what it was given, in a
   *  credentials directory holding `url` (none when undefined). */
  function run(url: string | undefined, home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-role-script-'))) {
    const bin = path.join(home, 'bin');
    const file = path.join(home, 'credentials', 'database_url');
    fs.mkdirSync(bin, { recursive: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(bin, 'psql'), `#!/bin/sh\nprintf '%s\\n' "$PGOPTIONS" "$*" >> "${home}/psql"\n`, { mode: 0o755 });
    fs.rmSync(path.join(home, 'psql'), { force: true });
    if (url !== undefined) fs.writeFileSync(file, `${url}\n`);
    const result = spawnSync('sh', [path.join(deployDir, 'postgres', 'karmax-role.sh')], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, KARMAX_DATABASE_URL_FILE: file },
    });
    const psql = fs.existsSync(path.join(home, 'psql')) ? fs.readFileSync(path.join(home, 'psql'), 'utf8').split('\n') : undefined;
    return { status: result.status, stderr: result.stderr, psql, file, home };
  }
  const homes: string[] = [];
  afterAll(() => { for (const home of homes) fs.rmSync(home, { recursive: true, force: true }); });
  const tracked = (url: string | undefined) => { const result = run(url); homes.push(result.home); return result; };

  it('applies the role SQL to the karmax database with the password from the app URL', () => {
    const password = 'ab'.repeat(32);
    const { status, psql } = tracked(`postgres://karmax:${password}@postgresql:5432/karmax`);
    expect(status).toBe(0);
    expect(psql![0]).toBe(`-c karmax.app_role=karmax -c karmax.app_password=${password} `
      + '-c karmax.private_databases=temporal,temporal_visibility');
    expect(psql![1]).toBe(`-v ON_ERROR_STOP=1 -d karmax -f ${path.join(deployDir, 'postgres', 'karmax-role.sql')}`);
  });

  // Only a superuser may create pg_stat_statements. Its view in the postgres
  // database reads every database's statements, so the app's database and its
  // dumps never carry the extension; and the superuser's connection options
  // (the app's password) are not given to it.
  it('creates the statement statistics extension in the postgres database, as the superuser', () => {
    const { status, psql } = tracked(`postgres://karmax:${'cd'.repeat(32)}@postgresql:5432/karmax`);
    expect(status).toBe(0);
    expect(psql!.slice(2, 4)).toEqual(['', '-v ON_ERROR_STOP=1 -d postgres -c CREATE EXTENSION IF NOT EXISTS pg_stat_statements']);
    expect(read('postgres/karmax-role.sql')).not.toContain('pg_stat_statements');
  });

  it('generates the URL once, readable by the app, when the volume has none', () => {
    const first = tracked(undefined);
    expect(first.status, first.stderr).toBe(0);
    const url = fs.readFileSync(first.file, 'utf8');
    const [, password] = /^postgres:\/\/karmax:([0-9a-f]{64})@postgresql:5432\/karmax\n$/.exec(url) ?? [];
    expect(password).toBeDefined();
    expect(first.psql![0]).toContain(`-c karmax.app_password=${password} `);
    expect(fs.statSync(first.file).mode & 0o777).toBe(0o644);
    const again = run(undefined, first.home);
    expect(again.status, again.stderr).toBe(0);
    expect(fs.readFileSync(first.file, 'utf8')).toBe(url);
    expect(fs.readdirSync(path.dirname(first.file))).toEqual(['database_url']);
  });

  // The password travels inside a connection option, so it must be exactly
  // what deploy/karmax generates: nothing that could end the option early.
  it.each([
    'postgres://temporal:abc@postgresql:5432/karmax',
    `postgres://karmax:${'ab'.repeat(32)} -c x=y@postgresql:5432/karmax`,
    'postgres://karmax:short@postgresql:5432/karmax',
  ])('refuses a URL it did not generate: %s', (url) => {
    const { status, stderr, psql } = tracked(url);
    expect(status).not.toBe(0);
    expect(stderr).toContain('database_url');
    expect(psql).toBeUndefined();
  });
});

// Temporal and the setup jobs use the superuser password, and releases before
// the karmax role handed it to the app too, so it is rotated after the switch.
describe('deploy/karmax rotate-postgres-password', () => {
  const operator = read('karmax');
  const roots: string[] = [];
  afterAll(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
  const before = 'KARMAX_DOMAIN=example.test\nPOSTGRES_PASSWORD=old\nSMTP_URL=smtp://kept.example.test\n';

  function rotate(refuse: boolean) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-rotate-')); roots.push(root);
    const deploy = path.join(root, 'deploy');
    fs.mkdirSync(deploy);
    const envFile = path.join(deploy, '.turnkey.env');
    fs.writeFileSync(envFile, before, { mode: 0o600 });
    // The real command with only its infrastructure stubbed: psql's stdin is
    // kept, since that is where the password must travel.
    const script = operator.slice(0, operator.indexOf('\nusage() {')) + `
need_docker() { :; }
dc() {
  printf '%s\\n' "$*" >> "$ROOT_DIR/operations"
  case "$*" in *psql*) cat > "$ROOT_DIR/psql-stdin"; [ ${refuse ? 1 : 0} = 0 ] ;; esac
}
wait_ready() { :; }
report_app_role() { echo reported >> "$ROOT_DIR/operations"; }
cmd_rotate_postgres_password
`;
    fs.writeFileSync(path.join(deploy, 'fixture-rotate'), script);
    const result = spawnSync('sh', [path.join(deploy, 'fixture-rotate')], { cwd: root, encoding: 'utf8' });
    const readIf = (file: string) => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    return { ...result, envFile, deploy, operations: readIf(path.join(root, 'operations')),
      stdin: readIf(path.join(root, 'psql-stdin')), env: fs.readFileSync(envFile, 'utf8') };
  }

  it('changes the password through psql\'s stdin, then the env file, then the services', () => {
    const result = rotate(false);
    expect(result.status, result.stderr).toBe(0);
    const [, password] = /^ALTER ROLE temporal PASSWORD '([0-9a-f]{64})';\n$/.exec(result.stdin) ?? [];
    expect(password).toBeDefined();
    expect(result.env).toBe(`KARMAX_DOMAIN=example.test\nSMTP_URL=smtp://kept.example.test\nPOSTGRES_PASSWORD=${password}\n`);
    expect(fs.statSync(result.envFile).mode & 0o777).toBe(0o600);
    expect(result.operations).not.toContain(password);
    // Only `ps` between them: up_stack asks Compose whether the app is replaced (it is not here).
    expect(result.operations).toMatch(/psql[^\n]*\n(?:ps -q app\n)*up -d --no-build --remove-orphans\n(?:ps -q app\n)*reported\n$/);
    expect(fs.readdirSync(result.deploy).sort()).toEqual(['.turnkey.env', 'fixture-rotate']);
  });

  it('changes nothing when PostgreSQL refuses the new password', () => {
    const result = rotate(true);
    expect(result.status).not.toBe(0);
    expect(result.env).toBe(before);
    expect(result.operations).not.toContain('up -d');
    expect(fs.readdirSync(result.deploy).sort()).toEqual(['.turnkey.env', 'fixture-rotate']);
  });
});

// Rotating the password restarted PostgreSQL under the running app, which had
// no database for 13 s and reported it from every loop that met it
// (tavya-error 7d24bf3cfe971d6f, 2026-12-09 21:17:54 UTC). Compose recreates a
// container whose configuration changed, and the password was part of
// PostgreSQL's, though PostgreSQL reads it only to initialise an empty data
// directory: afterwards it lives in the catalog, where ALTER ROLE changed it.
// Temporal and pg-backup sign in with it, so they do restart.
describe('a password rotation leaves PostgreSQL running', () => {
  const postgresql = turnkey.services.postgresql!;

  it('keeps the password out of PostgreSQL\'s container configuration', () => {
    expect(JSON.stringify(postgresql)).not.toMatch(/\$\{POSTGRES_PASSWORD\b/);
    expect(postgresql.environment?.POSTGRES_PASSWORD).toBeUndefined();
    expect(postgresql.environment?.POSTGRES_PASSWORD_FILE).toBe('/run/secrets/postgres_password');
    expect(postgresql.secrets).toContain('postgres_password');
    // From the variable, not a host file: an update runs the installed
    // release's deploy/karmax, which could not write a file this one adds.
    expect(turnkey.secrets.postgres_password).toEqual({ environment: 'POSTGRES_PASSWORD' });
  });

  // What Compose compares to decide on a recreate. Rendering needs only the
  // Compose CLI, not a daemon; CI always has it.
  const compose = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' }).status === 0;
  it.skipIf(!compose)('gives PostgreSQL the same configuration hash whatever the password, and Temporal a new one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-compose-hash-'));
    try {
      const hashes = (password: string) => {
        const env = path.join(dir, 'turnkey.env');
        fs.writeFileSync(env, `KARMAX_DOMAIN=karmax.example.com\nKARMAX_PREVIEW_DOMAIN=preview.karmax.example.com\nPOSTGRES_PASSWORD=${password}\n`);
        const result = spawnSync('docker', ['compose', '--project-directory', deployDir, '--env-file', env,
          '-f', path.join(deployDir, 'compose.turnkey.yml'), 'config', '--hash', '*'], { encoding: 'utf8' });
        expect(result.status, result.stderr).toBe(0);
        return Object.fromEntries(result.stdout.trim().split('\n').map(line => line.split(' ') as [string, string]));
      };
      const before = hashes('a'.repeat(64));
      const after = hashes('b'.repeat(64));
      expect(after.postgresql).toBe(before.postgresql);
      for (const service of ['temporal', 'pg-backup', 'temporal-schema', 'karmax-database'])
        expect(after[service], service).not.toBe(before[service]);
      expect(after.app).toBe(before.app);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

const postgres = process.env.KARMAX_TEST_POSTGRES_URL;

describe.skipIf(!postgres)('karmax-role.sql against PostgreSQL', () => {
  const suffix = crypto.randomBytes(6).toString('hex');
  const role = `karmax_role_${suffix}`;
  const database = `karmax_role_db_${suffix}`;
  const other = `karmax_role_private_${suffix}`;
  const password = crypto.randomBytes(32).toString('hex');
  const admin = new pg.Pool({ connectionString: postgres, max: 1 });
  const target = (db: string, user?: { name: string; password: string }) => {
    const url = new URL(postgres!);
    url.pathname = `/${db}`;
    if (user) { url.username = user.name; url.password = user.password; }
    return url.href;
  };
  const connect = async (db: string, user?: { name: string; password: string }, options?: string) => {
    const client = new pg.Client({ connectionString: target(db, user), ...(options ? { options } : {}) });
    await client.connect();
    return client;
  };
  const apply = async () => {
    const client = await connect(database, undefined,
      `-c karmax.app_role=${role} -c karmax.app_password=${password} -c karmax.private_databases=${other}`);
    try { await client.query(roleSql); } finally { await client.end(); }
  };
  let app: pg.Client;

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE ${database}`);
    await admin.query(`CREATE DATABASE ${other}`);
    // The state an existing install is in: tables the superuser created.
    const legacy = await connect(database);
    try {
      await legacy.query('CREATE TABLE tasks (id BIGSERIAL PRIMARY KEY, title TEXT NOT NULL)');
      await legacy.query("INSERT INTO tasks (title) VALUES ('before the role existed')");
      await legacy.query('CREATE INDEX tasks_title ON tasks (title)');
      // What a restored dump creates as the superuser besides tables.
      await legacy.query("CREATE FUNCTION next_id(n int) RETURNS int LANGUAGE sql AS 'SELECT n + 1'");
      await legacy.query("CREATE TYPE stage AS ENUM ('do', 'review')");
      await legacy.query('CREATE DOMAIN positive AS int CHECK (VALUE > 0)');
    } finally { await legacy.end(); }
    // Every start re-applies it, so it must be idempotent.
    await apply();
    await apply();
    app = await connect(database, { name: role, password });
  });

  afterAll(async () => {
    await app?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.query(`DROP DATABASE IF EXISTS ${other} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  });

  it('logs in with its password as an ordinary role', async () => {
    const { rows: [self] } = await app.query(
      'SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls FROM pg_roles WHERE rolname = current_user');
    expect(self).toEqual({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false });
  });

  it('takes over the tables, functions and types an older release created and keeps their data writable', async () => {
    const { rows } = await app.query("SELECT tableowner FROM pg_tables WHERE schemaname = 'public'");
    expect(rows).toEqual([{ tableowner: role }]);
    await app.query("INSERT INTO tasks (title) VALUES ('after')");
    expect((await app.query('SELECT title FROM tasks ORDER BY id')).rows.map((row) => row.title))
      .toEqual(['before the role existed', 'after']);
    await app.query("CREATE OR REPLACE FUNCTION next_id(n int) RETURNS int LANGUAGE sql AS 'SELECT n + 2'");
    await app.query("ALTER TYPE stage ADD VALUE IF NOT EXISTS 'done'");
    await app.query('ALTER DOMAIN positive SET NOT NULL');
    await app.query('CREATE TABLE later (id BIGSERIAL PRIMARY KEY)');
    await app.query('ALTER TABLE tasks ADD COLUMN done BOOLEAN');
    await app.query('DROP TABLE later');
  });

  it('cannot reach other databases, create roles or run programs as the server', async () => {
    await expect(connect(other, { name: role, password })).rejects.toMatchObject({ code: '42501' });
    await expect(app.query(`CREATE ROLE ${role}_escalated`)).rejects.toMatchObject({ code: '42501' });
    await expect(app.query("COPY tasks TO PROGRAM 'true'")).rejects.toMatchObject({ code: '42501' });
  });

  it('rejects a wrong password', async () => {
    await expect(connect(database, { name: role, password: 'ff'.repeat(32) })).rejects.toMatchObject({ code: '28P01' });
  });
});

// `deploy/karmax restore` loads each dump as the superuser without owners
// (a fresh volume may have no karmax role yet), and the role job hands
// everything to the app's role on the next start. Since #583 the app's own
// boot replaces functions it owns (karmax_seq), so anything the handover
// missed kept the restored app from starting (Rehearse upgrade step f).
describe.skipIf(!postgres)('a restored karmax database starts as the app role', () => {
  const suffix = crypto.randomBytes(6).toString('hex');
  const role = `karmax_restore_${suffix}`;
  const source = `karmax_restore_src_${suffix}`;
  const restored = `karmax_restore_dst_${suffix}`;
  const password = crypto.randomBytes(32).toString('hex');
  const admin = new pg.Pool({ connectionString: postgres, max: 1 });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-restore-'));
  const vaultDir = path.join(home, 'vault');
  const url = (db: string, user?: { name: string; password: string }) => {
    const target = new URL(postgres!);
    target.pathname = `/${db}`;
    if (user) { target.username = user.name; target.password = user.password; }
    return target.href;
  };
  const asApp = (db: string) => url(db, { name: role, password });
  const roleJob = async (db: string) => {
    const client = new pg.Client({ connectionString: url(db),
      options: `-c karmax.app_role=${role} -c karmax.app_password=${password} -c karmax.private_databases=` });
    await client.connect();
    try { await client.query(roleSql); } finally { await client.end(); }
  };
  // deploy/karmax dumps and restores with the server's own tools (in its
  // container); here they are the host's. A newer client than the server
  // writes settings the server does not know (pg_dump 17+: `SET
  // transaction_timeout`, CI #2285 on Ubuntu 26 against postgres:16), so the
  // server's major version is used when installed, and that one known skew
  // is the only error tolerated otherwise.
  const run = (command: string, args: string[], serverMajor: number) => {
    const own = `/usr/lib/postgresql/${serverMajor}/bin/${command}`;
    const result = spawnSync(fs.existsSync(own) ? own : command, args, { encoding: 'utf8' });
    if (result.error) throw new Error(`${command} is needed to rehearse a restore (PostgreSQL's client tools): ${result.error.message}`);
    const errors = result.stderr.split('\n').filter((line) => /\berror:/.test(line));
    const skew = errors.length > 0 && errors.every((line) => /unrecognized configuration parameter "transaction_timeout"/.test(line));
    if (!skew) expect(result.status, result.stderr).toBe(0);
  };
  const boot = { resolveScopes: async () => new Map(), audit: async () => undefined };
  const restoreFlags = '--no-owner --no-privileges';

  afterAll(async () => {
    for (const db of [source, restored]) await admin.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('restores the dump the way deploy/karmax restore does', () => {
    expect(read('karmax')).toContain(`pg_restore -U temporal ${restoreFlags} -d "$database"`);
  });

  it('boots the app, its vault and its sequences on the restored database', async () => {
    const { Store } = await import('../src/store/db.js');
    const { openSecretVault } = await import('../src/autonomy/vault-backend.js');
    const { INSTALLATION_SCOPE } = await import('../src/autonomy/vault-keys.js');
    // An install: the role job, then the app's first boot as its own role.
    await admin.query(`CREATE DATABASE ${source}`);
    await roleJob(source);
    const before = await Store.create(asApp(source), { hosted: true });
    try {
      const vault = await openSecretVault(vaultDir, before.db, boot);
      await vault.put('restore-check', 'sealed before the backup', INSTALLATION_SCOPE);
      await before.appendAudit({ principalId: 'system:test', action: 'before.backup' });
    } finally { await before.close(); }

    const serverMajor = Math.floor(Number((await admin.query('SHOW server_version_num')).rows[0].server_version_num) / 10_000);
    const dump = path.join(home, 'karmax.dump');
    run('pg_dump', ['-Fc', '-f', dump, `--dbname=${url(source)}`], serverMajor);
    await admin.query(`CREATE DATABASE ${restored}`);
    run('pg_restore', [...restoreFlags.split(' '), `--dbname=${url(restored)}`, dump], serverMajor);
    await roleJob(restored);

    const after = await Store.create(asApp(restored), { hosted: true });
    try {
      const vault = await openSecretVault(vaultDir, after.db, boot);
      expect(await vault.reveal('restore-check')).toBe('sealed before the backup');
      await after.appendAudit({ principalId: 'system:test', action: 'after.restore' });
      const actions = (await after.db.prepare('SELECT action FROM audit_log ORDER BY seq').all() as Array<{ action: string }>)
        .map((row) => row.action);
      expect(actions.slice(-2)).toEqual(['before.backup', 'after.restore']);
    } finally { await after.close(); }
    // Nothing in the app's database is left to the superuser, except what an
    // extension owns (Files search's pg_trgm/btree_gin): the role job leaves
    // those to their extension, and the app never replaces them.
    const client = new pg.Client({ connectionString: url(restored) });
    await client.connect();
    try {
      const { rows } = await client.query(`SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proowner <> $1::regrole
          AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')`, [role]);
      expect(rows).toEqual([]);
    } finally { await client.end(); }
  });
});
