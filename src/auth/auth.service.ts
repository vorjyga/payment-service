import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { DataSource, EntityManager } from 'typeorm';
import { first, one } from '../db/database';

const derive = promisify(scrypt);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
export interface Session {
  sub: string;
  sid: string;
}
export interface Credentials {
  email: string;
  password: string;
}

export async function createUser(db: EntityManager, { email, password }: Credentials) {
  const salt = randomBytes(16).toString('hex');
  const key = (await derive(password, salt, 64)) as Buffer;
  const user = await first<{ id: string }>(
    db,
    `INSERT INTO users(email,password_hash)
 VALUES ($1,$2) ON CONFLICT(email) DO NOTHING RETURNING id`,
    [email.toLowerCase(), salt + ':' + key.toString('hex')],
  );
  if (!user) throw new ConflictException('Email already registered');
  const wallet = await one<{ id: string }>(
    db,
    "INSERT INTO wallets(user_id,currency) VALUES($1,'USD') RETURNING id",
    [user.id],
  );
  return { userId: user.id, walletId: wallet.id };
}

@Injectable()
export class AuthService {
  constructor(
    private readonly db: DataSource,
    private readonly jwt: JwtService,
  ) {}
  private tokens({ sub, sid }: Session) {
    return {
      userId: sub,
      accessToken: this.jwt.sign({ sub, sid, kind: 'access' }, { expiresIn: '15m' }),
      refreshToken: this.jwt.sign(
        { sub, sid, kind: 'refresh', jti: randomUUID() },
        { expiresIn: '30d' },
      ),
    };
  }
  private verify(token: string, kind: 'access' | 'refresh'): Session {
    try {
      const payload = this.jwt.verify<Session & { kind: string }>(token, { algorithms: ['HS256'] });
      if (payload.kind === kind) return payload;
    } catch {}
    throw new UnauthorizedException();
  }
  async authenticate(header?: string) {
    const { sub, sid } = this.verify(header?.match(/^Bearer (\S+)$/i)?.[1] ?? '', 'access');
    if (
      !(await first(
        this.db.manager,
        'SELECT 1 FROM sessions WHERE id=$1 AND user_id=$2 AND expires_at>clock_timestamp()',
        [sid, sub],
      ))
    )
      throw new UnauthorizedException();
    return { sub, sid };
  }
  private async start(db: EntityManager, sub: string) {
    const sid = randomUUID();
    const result = this.tokens({ sid, sub });
    await db.query(
      "INSERT INTO sessions(id,user_id,refresh_hash,expires_at) VALUES ($1,$2,$3,clock_timestamp()+interval '30 days')",
      [sid, sub, digest(result.refreshToken)],
    );
    return result;
  }
  register(input: Credentials) {
    return this.db.transaction(async (db) => {
      const user = await createUser(db, input);
      return this.start(db, user.userId);
    });
  }
  async login({ email, password }: Credentials) {
    const user = await first<{ id: string; password_hash: string }>(
      this.db.manager,
      'SELECT * FROM users WHERE email=$1',
      [email.toLowerCase()],
    );
    if (!user) throw new UnauthorizedException();
    const [salt, key] = user.password_hash.split(':');
    const actual = (await derive(password, salt!, 64)) as Buffer;
    if (!timingSafeEqual(actual, Buffer.from(key!, 'hex'))) throw new UnauthorizedException();
    return this.start(this.db.manager, user.id);
  }
  async refresh(token: string) {
    const { sid, sub } = this.verify(token, 'refresh');
    const result = this.tokens({ sid, sub });
    const ok = await first(
      this.db.manager,
      `WITH rotated AS (
 UPDATE sessions SET refresh_hash=$1, expires_at=clock_timestamp()+interval '30 days'
 WHERE id=$2 AND user_id=$3 AND refresh_hash=$4 AND expires_at>clock_timestamp() RETURNING id)
 SELECT id FROM rotated`,
      [digest(result.refreshToken), sid, sub, digest(token)],
    );
    if (!ok) throw new UnauthorizedException();
    return result;
  }
  async logout({ sid, sub }: Session) {
    await this.db.query('DELETE FROM sessions WHERE id=$1 AND user_id=$2', [sid, sub]);
  }
}
