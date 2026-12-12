import 'dotenv/config';
import pg from 'pg';

const connectionString = String(process.env.DATABASE_URL).replace(/[?&]sslmode=[^&]*/g, '');
const c = new pg.Client({ connectionString });
await c.connect();
const r = await c.query(`
  select client_addr::text, application_name, state, count(*)::int as n
  from pg_stat_activity
  where datname = current_database()
  group by 1, 2, 3
  order by n desc
  limit 25
`);
console.log(JSON.stringify(r.rows, null, 1));

const d = await c.query(`select current_database() db, inet_server_addr()::text server, inet_server_port() port`);
console.log(JSON.stringify(d.rows));
await c.end();
