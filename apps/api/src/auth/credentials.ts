import { HttpException } from '@nestjs/common';
import { Algorithm, hash, verify } from '@node-rs/argon2';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';

export const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
export const password = z.string().refine((value) => {
  const length = Array.from(value).length;
  return length >= 15 && length <= 128;
});
export const digest = (value: string) =>
  createHash('sha256').update(value).digest('hex');
export const opaque = () => randomBytes(32).toString('base64url');
export const validOpaque = (value: string) => /^[a-zA-Z0-9_-]{43}$/.test(value);

let active = 0;
async function bounded<T>(operation: () => Promise<T>) {
  if (active >= 2)
    throw new HttpException({ code: 'authentication_busy' }, 429);
  active++;
  try {
    return await operation();
  } finally {
    active--;
  }
}

const options = {
  algorithm: Algorithm.Argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
};
export const hashPassword = (value: string) =>
  bounded(() => hash(value, options));
let dummy: string | undefined;
export const verifyPassword = (encoded: string | undefined, value: string) =>
  bounded(async () => {
    // Equal Argon2 work for unknown accounts. The dummy cannot authenticate anyone.
    const known = encoded ?? (dummy ??= await hash(opaque(), options));
    const valid = await verify(known, value);
    return Boolean(encoded) && valid;
  });
