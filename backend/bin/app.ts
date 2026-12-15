import path from 'node:path';
import { App } from 'aws-cdk-lib';
import { config } from 'dotenv';
import { GniddewPhotosStack } from '../lib/stack.js';

config({ path: path.join(import.meta.dirname, '..', '.env'), quiet: true });

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set. Copy backend/.env.example to backend/.env and fill it in.`);
  return value;
}

function optionalNumber(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a positive number.`);
  return value;
}

const MIB = 1024 * 1024;

const app = new App();

new GniddewPhotosStack(app, process.env.STACK_NAME?.trim() || 'GniddewPhotos', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.AWS_REGION?.trim() || process.env.CDK_DEFAULT_REGION,
  },
  eventCode: required('EVENT_CODE'),
  allowedOrigins: required('ALLOWED_ORIGINS')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean),
  alertEmail: process.env.ALERT_EMAIL?.trim() || undefined,
  monthlyBudgetUsd: optionalNumber('MONTHLY_BUDGET_USD', 10),
  googleOAuthParam: process.env.GOOGLE_OAUTH_PARAM?.trim() || '/gniddew-photos/google-oauth',
  maxImageBytes: Math.round(optionalNumber('MAX_IMAGE_MB', 200) * MIB),
  maxVideoBytes: Math.round(optionalNumber('MAX_VIDEO_MB', 4096) * MIB),
  archiveAfterDays: optionalNumber('ARCHIVE_AFTER_DAYS', 30),
});
