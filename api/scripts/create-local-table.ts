/**
 * Creates the reviews table in DynamoDB Local (docker-compose at the repo root).
 * Mirrors the production table: partition key `pk` only, TTL on `ttl`.
 *
 *   npm run create-local-table
 */
import {
  CreateTableCommand,
  DynamoDBClient,
  ResourceInUseException,
  UpdateTimeToLiveCommand,
} from "@aws-sdk/client-dynamodb";
import { optionalEnv } from "../src/config/env.ts";

const endpoint = optionalEnv("DYNAMODB_ENDPOINT", "http://localhost:8000");
const tableName = optionalEnv("REVIEW_TABLE_NAME", "local-human-review");

if (!/localhost|127\.0\.0\.1/.test(endpoint)) {
  throw new Error(
    `Refusing to create a table on non-local endpoint ${endpoint}`,
  );
}

const client = new DynamoDBClient({
  endpoint,
  region: optionalEnv("AWS_REGION", "us-east-1"),
  // DynamoDB Local accepts any credentials.
  credentials: { accessKeyId: "local", secretAccessKey: "local" },
});

try {
  await client.send(
    new CreateTableCommand({
      TableName: tableName,
      AttributeDefinitions: [{ AttributeName: "pk", AttributeType: "S" }],
      KeySchema: [{ AttributeName: "pk", KeyType: "HASH" }],
      BillingMode: "PAY_PER_REQUEST",
    }),
  );
  await client.send(
    new UpdateTimeToLiveCommand({
      TableName: tableName,
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
    }),
  );
  console.log(`Created ${tableName} at ${endpoint}`);
} catch (e) {
  if (e instanceof ResourceInUseException) {
    console.log(`${tableName} already exists at ${endpoint}`);
  } else {
    throw e;
  }
}
