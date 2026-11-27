import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('email_verification_codes')
export class EmailVerificationCode {
  @PrimaryColumn('uuid') user_id!: string;
  @Column({ type: 'varchar', length: 64 }) email_hash!: string;
  @Column({ type: 'varchar', length: 64 }) code_hash!: string;
  @Column({ type: 'integer', default: 0 }) failed_attempts!: number;
  @Column('timestamptz') resend_after!: Date;
  @Column('timestamptz') expires_at!: Date;
}
