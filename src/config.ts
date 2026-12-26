import 'dotenv/config';

function required(name: string) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
export const config = {
  local: process.env.APP_ENV === 'local',
  database: required('DATABASE_URL'),
  jwt: required('JWT_SECRET'),
  webhookSecret: required('WEBHOOK_SECRET'),
  webhookUrl: process.env.WEBHOOK_URL || 'http://127.0.0.1:3001/events',
  redis: {
    host: process.env.REDIS_HOST || 'localhost',
    port: Number(process.env.REDIS_PORT || 6379),
  },
  port: Number(process.env.PORT || 3000),
};
