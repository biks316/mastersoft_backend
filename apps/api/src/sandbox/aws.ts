import { ECSClient, DescribeTasksCommand, RunTaskCommand, StopTaskCommand } from "@aws-sdk/client-ecs";
import { DeleteObjectsCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { SandboxObjects, SandboxTasks } from "./service.js";

/** Sandbox objects in the artifact bucket, under the sandbox/ prefix. */
export function createS3SandboxObjects(bucket: string, client: S3Client = new S3Client({})): SandboxObjects {
  return {
    async putJson(key, value) {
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
    async putText(key, text, contentType) {
      await client.send(
        new PutObjectCommand({ Bucket: bucket, Key: key, Body: text, ContentType: contentType, ServerSideEncryption: "AES256" }),
      );
    },
    async getJson(key) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        const text = await out.Body?.transformToString();
        return text === undefined ? null : (JSON.parse(text) as unknown);
      } catch (err) {
        if ((err as { name?: string })?.name === "NoSuchKey") return null;
        throw err;
      }
    },
    presignGet(key, expiresInSeconds) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: expiresInSeconds });
    },
    presignPut(key, expiresInSeconds) {
      // No content type is signed, so the runner can send its own header.
      return getSignedUrl(client, new PutObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: expiresInSeconds });
    },
    async listKeys(prefix) {
      const keys: string[] = [];
      let token: string | undefined;
      do {
        const out = await client.send(
          new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }),
        );
        for (const item of out.Contents ?? []) if (item.Key) keys.push(item.Key);
        token = out.IsTruncated ? out.NextContinuationToken : undefined;
      } while (token);
      return keys;
    },
    async deletePrefix(prefix) {
      if (!prefix.startsWith("sandbox/")) throw new Error("refusing to delete outside sandbox/");
      const keys = await this.listKeys(prefix);
      for (let i = 0; i < keys.length; i += 1000) {
        await client.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
          }),
        );
      }
    },
  };
}

export interface EcsSandboxSettings {
  cluster: string;
  taskFamily: string;
  subnets: string[];
  securityGroup: string;
}

/** Temporary Fargate tasks for sandbox runs. The task runs in a public subnet with a public IP, so it can reach npm and S3. */
export function createEcsSandboxTasks(settings: EcsSandboxSettings, client: ECSClient = new ECSClient({})): SandboxTasks {
  return {
    async start({ runId, workspaceUrl, resultUrl, runnerUrl }) {
      const out = await client.send(
        new RunTaskCommand({
          cluster: settings.cluster,
          taskDefinition: settings.taskFamily,
          launchType: "FARGATE",
          count: 1,
          startedBy: "architect-sandbox",
          tags: [{ key: "sandboxRunId", value: runId }, { key: "ttl", value: "30m" }],
          networkConfiguration: {
            awsvpcConfiguration: {
              subnets: settings.subnets,
              securityGroups: [settings.securityGroup],
              assignPublicIp: "ENABLED",
            },
          },
          overrides: {
            containerOverrides: [
              {
                name: "runner",
                environment: [
                  { name: "WORKSPACE_URL", value: workspaceUrl },
                  { name: "RESULT_URL", value: resultUrl },
                  { name: "RUNNER_URL", value: runnerUrl },
                ],
              },
            ],
          },
        }),
      );
      const arn = out.tasks?.[0]?.taskArn;
      if (!arn) throw new Error(`RunTask failed: ${out.failures?.[0]?.reason ?? "no task"}`);
      return arn;
    },
    async stop(taskArn, reason) {
      await client.send(new StopTaskCommand({ cluster: settings.cluster, task: taskArn, reason }));
    },
    async describe(taskArn) {
      const out = await client.send(new DescribeTasksCommand({ cluster: settings.cluster, tasks: [taskArn] }));
      const task = out.tasks?.[0];
      if (!task) return { lastStatus: "STOPPED", stoppedReason: "task not found" };
      return { lastStatus: task.lastStatus ?? "UNKNOWN", ...(task.stoppedReason ? { stoppedReason: task.stoppedReason } : {}) };
    },
  };
}
