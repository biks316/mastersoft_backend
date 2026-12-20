import { DeleteMessageCommand, ReceiveMessageCommand, SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { JobKind } from "../store/types.js";

/** Only ids travel in the queue. Inputs and results live in S3, which keeps messages small. */
export interface JobMessage {
  jobId: string;
  teamId: string;
  projectId: string;
  kind: JobKind;
}

export interface JobQueue {
  send(message: JobMessage): Promise<void>;
}

export function createSqsJobQueue(queueUrl: string, client: SQSClient = new SQSClient({})): JobQueue {
  return {
    async send(message) {
      await client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(message) }));
    },
  };
}

export function createMemoryJobQueue(): JobQueue & { messages: JobMessage[] } {
  const messages: JobMessage[] = [];
  return {
    messages,
    async send(message) {
      messages.push(message);
    },
  };
}

export interface QueueWorkerOptions {
  queueUrl: string;
  handle: (message: JobMessage) => Promise<void>;
  client?: SQSClient;
  log?: (entry: Record<string, unknown>) => void;
}

/**
 * Long-polls the queue and handles one message at a time. The message is deleted only after the
 * handler finishes, so a crash leaves it for redelivery. The queue's redrive policy sends repeat
 * failures to the dead-letter queue.
 */
export function startQueueWorker(options: QueueWorkerOptions): { stop: () => void } {
  const client = options.client ?? new SQSClient({});
  const log = options.log ?? ((entry) => console.log(JSON.stringify(entry)));
  let running = true;

  const loop = async () => {
    while (running) {
      try {
        const out = await client.send(
          new ReceiveMessageCommand({ QueueUrl: options.queueUrl, MaxNumberOfMessages: 1, WaitTimeSeconds: 20 }),
        );
        for (const msg of out.Messages ?? []) {
          let parsed: JobMessage;
          try {
            parsed = JSON.parse(msg.Body ?? "") as JobMessage;
          } catch {
            log({ event: "job_message_invalid" });
            await client.send(new DeleteMessageCommand({ QueueUrl: options.queueUrl, ReceiptHandle: msg.ReceiptHandle }));
            continue;
          }
          await options.handle(parsed);
          await client.send(new DeleteMessageCommand({ QueueUrl: options.queueUrl, ReceiptHandle: msg.ReceiptHandle }));
        }
      } catch (error) {
        log({ event: "queue_poll_error", errorName: (error as Error)?.name ?? "unknown" });
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  };
  void loop();
  return {
    stop: () => {
      running = false;
    },
  };
}
