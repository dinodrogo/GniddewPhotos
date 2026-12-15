import { S3Client } from '@aws-sdk/client-s3';
import { SSMClient } from '@aws-sdk/client-ssm';
import type { Context, SQSBatchResponse, SQSEvent } from 'aws-lambda';
import { processMessages, type ProcessorDeps } from './batch.js';
import { createGoogleSettingsLoader, readConfig } from './config.js';
import { GooglePhotosClient } from './google.js';
import { AccessTokenProvider } from './oauth.js';
import { createS3Store } from './s3.js';

type ContainerDeps = Omit<ProcessorDeps, 'remainingMs'>;

let deps: ContainerDeps | undefined;

function containerDeps(): ContainerDeps {
  if (deps) return deps;

  const config = readConfig(process.env);
  const settings = createGoogleSettingsLoader(new SSMClient({}), config.oauthParameter);
  // After invalid_grant the parameter is read again, so a rerun of google-auth takes effect without a redeploy.
  const tokens = new AccessTokenProvider(() => settings.get(), { onInvalidGrant: () => settings.clear() });

  deps = {
    bucket: config.bucket,
    limits: config.limits,
    store: createS3Store(new S3Client({}), config.bucket),
    photos: new GooglePhotosClient({ tokens }),
    getAlbumId: async () => (await settings.get()).albumId,
  };
  return deps;
}

export const handler = async (event: SQSEvent, context: Context): Promise<SQSBatchResponse> =>
  processMessages(event.Records, {
    ...containerDeps(),
    remainingMs: () => context.getRemainingTimeInMillis(),
  });
