import { DataSource, EntityManager } from 'typeorm';
import { config } from '../config';
import { Initial1780000000000 } from './migrations/initial';

export function database() {
  return new DataSource({
    type: 'postgres',
    url: config.database,
    migrations: [Initial1780000000000],
    synchronize: false,
    parseInt8: true,
    poolSize: 16,
  });
}

export async function rows<T>(db: EntityManager, sql: string, args: unknown[] = []): Promise<T[]> {
  return db.query(sql, args);
}
export async function first<T>(
  db: EntityManager,
  sql: string,
  args: unknown[] = [],
): Promise<T | undefined> {
  return (await rows<T>(db, sql, args))[0];
}
export async function one<T>(db: EntityManager, sql: string, args: unknown[] = []): Promise<T> {
  const result = await first<T>(db, sql, args);
  if (!result) throw new Error('Expected a database row');
  return result;
}
