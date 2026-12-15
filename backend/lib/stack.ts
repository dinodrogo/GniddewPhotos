import path from 'node:path';
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from 'aws-cdk-lib';
import { CorsHttpMethod, HttpApi, HttpMethod, HttpStage } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { CfnBudget } from 'aws-cdk-lib/aws-budgets';
import { Alarm, ComparisonOperator, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch';
import { SnsAction } from 'aws-cdk-lib/aws-cloudwatch-actions';
import { Effect, PolicyStatement } from 'aws-cdk-lib/aws-iam';
import { Architecture, Runtime } from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { NodejsFunction, OutputFormat, type NodejsFunctionProps } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { BlockPublicAccess, Bucket, BucketEncryption, EventType, HttpMethods, ObjectOwnership, StorageClass } from 'aws-cdk-lib/aws-s3';
import { SqsDestination } from 'aws-cdk-lib/aws-s3-notifications';
import { Topic } from 'aws-cdk-lib/aws-sns';
import { EmailSubscription } from 'aws-cdk-lib/aws-sns-subscriptions';
import { Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

export interface GniddewPhotosStackProps extends StackProps {
  eventCode: string;
  allowedOrigins: string[];
  alertEmail?: string;
  monthlyBudgetUsd: number;
  googleOAuthParam: string;
  maxImageBytes: number;
  maxVideoBytes: number;
  archiveAfterDays: number;
}

const LAMBDA_DIR = path.join(import.meta.dirname, '..', 'lambda');
const UPLOAD_PREFIX = 'uploads/';
const PROCESSOR_TIMEOUT = Duration.minutes(15);

export class GniddewPhotosStack extends Stack {
  constructor(scope: Construct, id: string, props: GniddewPhotosStackProps) {
    super(scope, id, props);

    const bucket = new Bucket(this, 'UploadBucket', {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: RemovalPolicy.RETAIN,
      cors: [
        {
          allowedOrigins: props.allowedOrigins,
          allowedMethods: [HttpMethods.POST, HttpMethods.PUT],
          allowedHeaders: ['*'],
          exposedHeaders: ['ETag'],
          maxAge: 3600,
        },
      ],
      lifecycleRules: [
        { id: 'abort-incomplete-multipart', abortIncompleteMultipartUploadAfter: Duration.days(3) },
        { id: 'expire-rejected', tagFilters: { status: 'rejected' }, expiration: Duration.days(7) },
        {
          id: 'archive-processed',
          prefix: UPLOAD_PREFIX,
          tagFilters: { status: 'done' },
          transitions: [{ storageClass: StorageClass.DEEP_ARCHIVE, transitionAfter: Duration.days(props.archiveAfterDays) }],
        },
      ],
    });

    const deadLetterQueue = new Queue(this, 'ProcessorDLQ', {
      retentionPeriod: Duration.days(14),
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    const queue = new Queue(this, 'ProcessorQueue', {
      visibilityTimeout: Duration.minutes(PROCESSOR_TIMEOUT.toMinutes() * 6),
      retentionPeriod: Duration.days(14),
      encryption: QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      deadLetterQueue: { queue: deadLetterQueue, maxReceiveCount: 5 },
    });

    bucket.addEventNotification(EventType.OBJECT_CREATED, new SqsDestination(queue), { prefix: UPLOAD_PREFIX });

    const limitsEnv = {
      MAX_IMAGE_BYTES: String(props.maxImageBytes),
      MAX_VIDEO_BYTES: String(props.maxVideoBytes),
    };

    const apiFunction = new NodejsFunction(this, 'ApiFunction', {
      ...lambdaDefaults(this, 'ApiFunction'),
      entry: path.join(LAMBDA_DIR, 'api', 'index.ts'),
      memorySize: 256,
      timeout: Duration.seconds(10),
      environment: {
        NODE_OPTIONS: '--enable-source-maps',
        BUCKET_NAME: bucket.bucketName,
        EVENT_CODE: props.eventCode,
        ...limitsEnv,
      },
    });
    apiFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
        resources: [bucket.arnForObjects(`${UPLOAD_PREFIX}*`)],
      }),
    );

    const processorFunction = new NodejsFunction(this, 'ProcessorFunction', {
      ...lambdaDefaults(this, 'ProcessorFunction'),
      entry: path.join(LAMBDA_DIR, 'processor', 'index.ts'),
      memorySize: 1024,
      timeout: PROCESSOR_TIMEOUT,
      environment: {
        NODE_OPTIONS: '--enable-source-maps',
        BUCKET_NAME: bucket.bucketName,
        GOOGLE_OAUTH_PARAM: props.googleOAuthParam,
        ...limitsEnv,
      },
    });
    processorFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:GetObject', 's3:GetObjectTagging', 's3:PutObjectTagging'],
        resources: [bucket.arnForObjects(`${UPLOAD_PREFIX}*`)],
      }),
    );
    processorFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['s3:ListBucket'],
        resources: [bucket.bucketArn],
        conditions: { StringLike: { 's3:prefix': [`${UPLOAD_PREFIX}*`] } },
      }),
    );
    processorFunction.addToRolePolicy(
      new PolicyStatement({
        effect: Effect.ALLOW,
        actions: ['ssm:GetParameter'],
        resources: [
          Stack.of(this).formatArn({
            service: 'ssm',
            resource: 'parameter',
            resourceName: props.googleOAuthParam.replace(/^\//, ''),
          }),
        ],
      }),
    );
    processorFunction.addEventSource(
      new SqsEventSource(queue, {
        batchSize: 10,
        maxBatchingWindow: Duration.seconds(30),
        reportBatchItemFailures: true,
        maxConcurrency: 2,
      }),
    );

    const api = new HttpApi(this, 'HttpApi', {
      createDefaultStage: false,
      corsPreflight: {
        allowOrigins: props.allowedOrigins,
        allowMethods: [CorsHttpMethod.POST, CorsHttpMethod.OPTIONS],
        allowHeaders: ['content-type'],
        maxAge: Duration.hours(1),
      },
    });
    new HttpStage(this, 'DefaultStage', {
      httpApi: api,
      stageName: '$default',
      autoDeploy: true,
      throttle: { rateLimit: 25, burstLimit: 50 },
    });
    const integration = new HttpLambdaIntegration('ApiIntegration', apiFunction);
    for (const routePath of ['/verify', '/uploads', '/uploads/parts', '/uploads/complete', '/uploads/abort']) {
      api.addRoutes({ path: routePath, methods: [HttpMethod.POST], integration });
    }

    if (props.alertEmail) {
      const alerts = new Topic(this, 'AlertTopic', { enforceSSL: true });
      alerts.addSubscription(new EmailSubscription(props.alertEmail));

      const dlqAlarm = new Alarm(this, 'DeadLetterAlarm', {
        alarmDescription: 'Uploads failed to reach Google Photos and are waiting in the dead letter queue.',
        metric: deadLetterQueue.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(5) }),
        threshold: 0,
        comparisonOperator: ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      });
      dlqAlarm.addAlarmAction(new SnsAction(alerts));

      const processorErrors = new Alarm(this, 'ProcessorErrorAlarm', {
        alarmDescription: 'The Google Photos processor is throwing errors.',
        metric: processorFunction.metricErrors({ period: Duration.minutes(15) }),
        threshold: 3,
        comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: TreatMissingData.NOT_BREACHING,
      });
      processorErrors.addAlarmAction(new SnsAction(alerts));

      new CfnBudget(this, 'MonthlyBudget', {
        budget: {
          budgetName: `${this.stackName}-monthly`,
          budgetType: 'COST',
          timeUnit: 'MONTHLY',
          budgetLimit: { amount: props.monthlyBudgetUsd, unit: 'USD' },
        },
        notificationsWithSubscribers: [
          {
            notification: { notificationType: 'ACTUAL', comparisonOperator: 'GREATER_THAN', threshold: 80, thresholdType: 'PERCENTAGE' },
            subscribers: [{ subscriptionType: 'EMAIL', address: props.alertEmail }],
          },
          {
            notification: { notificationType: 'FORECASTED', comparisonOperator: 'GREATER_THAN', threshold: 100, thresholdType: 'PERCENTAGE' },
            subscribers: [{ subscriptionType: 'EMAIL', address: props.alertEmail }],
          },
        ],
      });
    }

    new CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint, description: 'Set this as VITE_API_URL in the frontend.' });
    new CfnOutput(this, 'BucketName', { value: bucket.bucketName });
    new CfnOutput(this, 'DeadLetterQueueUrl', { value: deadLetterQueue.queueUrl });
  }
}

function lambdaDefaults(scope: Construct, id: string): Partial<NodejsFunctionProps> {
  return {
    runtime: Runtime.NODEJS_24_X,
    architecture: Architecture.ARM_64,
    handler: 'handler',
    depsLockFilePath: path.join(import.meta.dirname, '..', 'package-lock.json'),
    logGroup: new LogGroup(scope, `${id}Logs`, {
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    }),
    bundling: {
      format: OutputFormat.ESM,
      target: 'node24',
      minify: true,
      sourceMap: true,
      externalModules: [],
      mainFields: ['module', 'main'],
      banner: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);",
    },
  };
}
