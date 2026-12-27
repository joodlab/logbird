// Drains once against an endpoint that never answers. The test kills this process mid-request.
import pg from 'pg';
import { createOutbox } from '../src/index';

const [connectionString, endpoint] = process.argv.slice(2) as [string, string];
const db = new pg.Pool({ connectionString });
await createOutbox({ db, endpoint, apiKey: 'fictional', requestTimeoutMs: 10_000 }).drain();
