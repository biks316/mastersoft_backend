import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { FileStore, JobRecord, ProjectRecord, ProjectStore } from "./types.js";

/**
 * One DynamoDB table: pk = TEAM#<teamId>, sk = PROJECT#<id> or JOB#<id>.
 * The record is stored as JSON in `data`, so reads and writes stay in one place.
 * DynamoDB items are capped at 400 KB. Large generated output goes to S3, not here.
 */
export function createDynamoProjectStore(tableName: string, client?: DynamoDBDocumentClient): ProjectStore {
  const doc =
    client ?? DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });

  async function read<T>(teamId: string, sk: string): Promise<T | null> {
    const out = await doc.send(new GetCommand({ TableName: tableName, Key: { pk: `TEAM#${teamId}`, sk } }));
    const data = out.Item?.["data"];
    return typeof data === "string" ? (JSON.parse(data) as T) : null;
  }

  async function write(teamId: string, sk: string, record: unknown, updatedAt: string): Promise<void> {
    await doc.send(
      new PutCommand({
        TableName: tableName,
        Item: { pk: `TEAM#${teamId}`, sk, data: JSON.stringify(record), updatedAt },
      }),
    );
  }

  return {
    getProject: (teamId, projectId) => read<ProjectRecord>(teamId, `PROJECT#${projectId}`),
    async listProjects(teamId) {
      // One page of up to 200 projects per team; the sort key prefix keeps jobs out of the result.
      const out = await doc.send(
        new QueryCommand({
          TableName: tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: { ":pk": `TEAM#${teamId}`, ":prefix": "PROJECT#" },
          Limit: 200,
        }),
      );
      const records = (out.Items ?? []).map((item) => JSON.parse(String(item["data"])) as ProjectRecord);
      return records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    putProject: (r) => write(r.teamId, `PROJECT#${r.id}`, r, r.updatedAt),
    getJob: (teamId, jobId) => read<JobRecord>(teamId, `JOB#${jobId}`),
    putJob: (r) => write(r.teamId, `JOB#${r.id}`, r, r.updatedAt),
  };
}

/** Results and job inputs. Keys include the team id. */
export function createS3FileStore(bucket: string, client: S3Client = new S3Client({})): FileStore {
  return {
    async put(key, value) {
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: JSON.stringify(value),
          ContentType: "application/json",
          ServerSideEncryption: "AES256",
        }),
      );
    },
    async get(key) {
      const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      const text = await out.Body?.transformToString();
      return text === undefined ? null : (JSON.parse(text) as unknown);
    },
  };
}
