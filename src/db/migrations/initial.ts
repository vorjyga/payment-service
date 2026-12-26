import { MigrationInterface, QueryRunner } from 'typeorm';

export class Initial1780000000000 implements MigrationInterface {
  async up(runner: QueryRunner) {
    await runner.query(`
 CREATE TABLE users (
   id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
   email text UNIQUE NOT NULL,
   password_hash text NOT NULL
 );
 CREATE TABLE sessions (
   id uuid PRIMARY KEY,
   user_id uuid NOT NULL REFERENCES users,
   refresh_hash text NOT NULL,
   expires_at timestamptz NOT NULL
 );
 CREATE TABLE wallets (
   id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
   user_id uuid NOT NULL REFERENCES users,
   currency text NOT NULL CHECK(currency IN ('USD','EUR','GBP')),
   available bigint NOT NULL DEFAULT 0 CHECK(available >= 0),
   reserved bigint NOT NULL DEFAULT 0 CHECK(reserved >= 0),
   total bigint GENERATED ALWAYS AS (available + reserved) STORED,
   CHECK(total <= 9007199254740991),
   UNIQUE(user_id,currency)
 );
 CREATE TABLE payments (
   id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
   wallet_id uuid NOT NULL REFERENCES wallets,
   amount bigint NOT NULL CHECK(amount BETWEEN 1 AND 9007199254740991),
   captured bigint NOT NULL DEFAULT 0,
   status text NOT NULL DEFAULT 'reserved',
   expires_at timestamptz NOT NULL,
   created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
   CHECK(captured BETWEEN 0 AND amount),
   CHECK((status='reserved' AND captured=0)
      OR (status='partial' AND captured>0 AND captured<amount)
      OR (status='captured' AND captured=amount)
      OR (status IN ('cancelled','expired') AND captured<amount))
 );
 CREATE INDEX payments_wallet ON payments(wallet_id, created_at DESC);
 CREATE INDEX payments_due ON payments(expires_at) WHERE status IN ('reserved','partial');

 CREATE TABLE ledger (
   id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
   operation_id uuid NOT NULL,
   wallet_id uuid NOT NULL REFERENCES wallets,
   payment_id uuid REFERENCES payments,
   type text NOT NULL,
   available_delta bigint NOT NULL,
   reserved_delta bigint NOT NULL,
   created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
   UNIQUE(operation_id, wallet_id),
   CHECK((payment_id IS NULL) = (type IN ('deposit','transfer_in','transfer_out'))),
   CHECK((type IN ('deposit','transfer_in') AND available_delta>0 AND reserved_delta=0)
      OR (type='transfer_out' AND available_delta<0 AND reserved_delta=0)
      OR (type='reserve' AND reserved_delta>0 AND available_delta=-reserved_delta)
      OR (type='capture' AND reserved_delta<0 AND available_delta=0)
      OR (type IN ('cancel','expire') AND reserved_delta<0 AND available_delta=-reserved_delta))
 );
 CREATE INDEX ledger_wallet ON ledger(wallet_id, id DESC);
 CREATE FUNCTION apply_entry() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
   UPDATE wallets SET available=available+NEW.available_delta,
                      reserved=reserved+NEW.reserved_delta
     WHERE id=NEW.wallet_id;
   RETURN NEW;
 END $$;
 CREATE TRIGGER post_entry AFTER INSERT ON ledger FOR EACH ROW EXECUTE FUNCTION apply_entry();

 CREATE FUNCTION reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN
   RAISE EXCEPTION 'immutable ledger';
 END $$;
 CREATE TRIGGER immutable_ledger BEFORE UPDATE OR DELETE OR TRUNCATE ON ledger
   FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();
 CREATE TRIGGER protect_balances BEFORE UPDATE OF available,reserved ON wallets
   FOR EACH ROW WHEN (pg_trigger_depth()=0) EXECUTE FUNCTION reject_mutation();

 CREATE TABLE idempotency (
   user_id uuid NOT NULL REFERENCES users,
   key text NOT NULL,
   fingerprint text NOT NULL,
   status integer,
   body jsonb,
   created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
   PRIMARY KEY(user_id,key)
 );
 CREATE TABLE webhooks (
   event_id uuid PRIMARY KEY,
   payment_id uuid NOT NULL REFERENCES payments,
   payload text NOT NULL,
   status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','failed')),
   attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 5),
   next_at timestamptz NOT NULL DEFAULT clock_timestamp(),
   last_error text,
   delivered_at timestamptz
 );
 CREATE INDEX webhook_due ON webhooks(next_at) WHERE status='pending';
 `);
  }
  async down(runner: QueryRunner) {
    await runner.query(`DROP TABLE webhooks,idempotency,ledger,payments,wallets,sessions,users;
 DROP FUNCTION apply_entry(),reject_mutation();`);
  }
}
