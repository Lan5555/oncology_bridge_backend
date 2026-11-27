import { BadRequestException, Injectable } from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { randomInt, timingSafeEqual } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { EncryptionService } from '../encryption/encryption.service';
import { ResponseHelper } from '../helpers/response-helper';
import { User } from '../users/entities/user.entity';
import { EmailService } from './email.service';
import { EmailVerificationCode } from './entities/email-verification-code.entity';

const CODE_LIFETIME_MS = 10 * 60_000;
const RESEND_INTERVAL_MS = 60_000;
const MAX_ATTEMPTS = 5;

@Injectable()
export class EmailVerificationService {
  constructor(
    private readonly db: DataSource,
    private readonly emails: EmailService,
    private readonly encryption: EncryptionService,
  ) {}

  async issue(user: User, manager: EntityManager) {
    this.emails.assertConfigured();
    const code = randomInt(1_000_000).toString().padStart(6, '0');
    const now = Date.now();
    const expiresAt = new Date(now + CODE_LIFETIME_MS);
    await manager.getRepository(EmailVerificationCode).upsert(
      {
        user_id: user.id,
        email_hash: user.email_hash,
        code_hash: this.encryption
          .hashEmailVerificationCode(user.id, user.email_hash, code)
          .toString('hex'),
        failed_attempts: 0,
        resend_after: new Date(now + RESEND_INTERVAL_MS),
        expires_at: expiresAt,
      },
      ['user_id'],
    );
    await this.emails.queueEmailVerification(
      this.encryption.decrypt(user.email).trim(),
      code,
      expiresAt,
      manager,
    );
  }

  async resend(email: string, password: string) {
    this.emails.assertConfigured();
    const emailHash = this.encryption.hash(email);
    const existing = await this.db.getRepository(User).findOneBy({
      email_hash: emailHash,
    });
    if (
      existing?.email_verification_pending &&
      (await bcrypt.compare(password, existing.password_hash))
    ) {
      await this.db.transaction(async (manager) => {
        const user = await this.lockUser(manager, emailHash);
        if (
          !user?.email_verification_pending ||
          user.password_hash !== existing.password_hash
        )
          return;
        const current = await manager
          .getRepository(EmailVerificationCode)
          .findOneBy({ user_id: user.id });
        if (
          current?.email_hash === emailHash &&
          current.resend_after.getTime() > Date.now()
        )
          return;
        await this.issue(user, manager);
      });
    }
    return ResponseHelper.Success(
      'If verification is pending and the credentials are correct, a code will be emailed when available.',
      { resendAfterSeconds: RESEND_INTERVAL_MS / 1000 },
    );
  }

  async verify(email: string, code: string) {
    const emailHash = this.encryption.hash(email);
    const verified = await this.db.transaction(async (manager) => {
      const user = await this.lockUser(manager, emailHash);
      if (!user?.email_verification_pending) return false;
      const codes = manager.getRepository(EmailVerificationCode);
      const current = await codes.findOneBy({ user_id: user.id });
      if (
        !current ||
        current.email_hash !== emailHash ||
        current.expires_at.getTime() <= Date.now() ||
        current.failed_attempts >= MAX_ATTEMPTS
      )
        return false;
      const actual = this.encryption.hashEmailVerificationCode(
        user.id,
        emailHash,
        code,
      );
      if (!timingSafeEqual(actual, Buffer.from(current.code_hash, 'hex'))) {
        // Return normally so the failed attempt commits with the transaction.
        await codes.increment({ user_id: user.id }, 'failed_attempts', 1);
        return false;
      }
      await manager
        .getRepository(User)
        .update(user.id, { email_verification_pending: false });
      await codes.delete({ user_id: user.id });
      return true;
    });
    if (!verified)
      throw new BadRequestException(
        'Invalid or expired verification code. Request a new code if needed.',
      );
    return ResponseHelper.Success('Email verified', { emailVerified: true });
  }

  private lockUser(manager: EntityManager, emailHash: string) {
    return manager.getRepository(User).findOne({
      where: { email_hash: emailHash },
      lock: { mode: 'pessimistic_write' },
    });
  }
}
