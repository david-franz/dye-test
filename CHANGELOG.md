# dye-test

## 0.1.0-alpha.0

### Minor Changes

- First alpha of dye-test: end-to-end tests for event-driven systems on AWS, in YAML or TypeScript. Sends marked data into Kinesis, SQS, SNS, EventBridge, S3, DynamoDB or an HTTP API; watches for it on Kinesis streams, in DynamoDB items and S3 objects, in CloudWatch logs, and on SNS topics, SQS queues and EventBridge buses through their consumers' logs; records per-hop timing; cleans up after itself, even after a crash. Creates nothing in an environment unless it sets `createTaps`.
