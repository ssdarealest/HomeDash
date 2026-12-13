import postgres from 'postgres';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error('DATABASE_URL is required for the PostgreSQL integration check.');
}

const sql = postgres(connectionString, { max: 1, connect_timeout: 10 });
try {
  const [row] = await sql`select 1 as connected`;
  if (row?.connected !== 1) {
    throw new Error('PostgreSQL did not return the expected integration result.');
  }
  console.log('PostgreSQL accepted a query and returned the expected result.');
} finally {
  await sql.end();
}
