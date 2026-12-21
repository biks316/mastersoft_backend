import type {
  DesignAdrOutput,
  DesignOptionsOutput,
  GeneratePlanOutput,
  ProjectSpec,
  ProjectSpecDraft,
} from "@architect/shared";

export interface DiscoveryTurn {
  role: "user" | "assistant";
  text: string;
}

export interface StoredAdr extends DesignAdrOutput {
  id: string;
  optionId: string;
}

export interface ProjectRecord {
  id: string;
  teamId: string;
  name: string;
  discovery: { history: DiscoveryTurn[]; specDraft: ProjectSpecDraft; isComplete: boolean };
  /** The approved spec. Set by discover/finalize. Every later call loads it from here. */
  spec?: ProjectSpec;
  options?: DesignOptionsOutput;
  adrs: StoredAdr[];
  plan?: GeneratePlanOutput;
  /** The framework the code is generated for. Chosen when the plan is made. */
  framework?: string;
  /** The most recent generate.files job that succeeded. Its result is the project's code. */
  filesJobId?: string;
  updatedAt: string;
}

export type JobKind = "generate.files" | "generate.refine" | "observe.incident";
/** Jobs whose result is project code. Each can be saved, refined and run. */
export const CODE_JOB_KINDS: readonly JobKind[] = ["generate.files", "generate.refine"];
export type JobStatus = "queued" | "running" | "succeeded" | "failed";

export interface JobRecord {
  id: string;
  teamId: string;
  projectId: string;
  kind: JobKind;
  status: JobStatus;
  /** S3 key of the job's input (incident logs etc.). Input is kept out of the queue message. */
  inputKey?: string;
  /** S3 key of the job's result. */
  resultKey?: string;
  error?: string;
  /** Files written so far, for jobs that write many items. */
  progress?: { done: number; total: number };
  createdAt: string;
  updatedAt: string;
}

/**
 * Every read and write is scoped by teamId. A team id that doesn't own a record gets "not found",
 * never "forbidden", so ids can't be probed across teams.
 */
export interface ProjectStore {
  getProject(teamId: string, projectId: string): Promise<ProjectRecord | null>;
  /** The team's projects, most recently updated first. */
  listProjects(teamId: string): Promise<ProjectRecord[]>;
  putProject(record: ProjectRecord): Promise<void>;
  getJob(teamId: string, jobId: string): Promise<JobRecord | null>;
  putJob(record: JobRecord): Promise<void>;
}

export interface FileStore {
  put(key: string, value: unknown): Promise<void>;
  get(key: string): Promise<unknown | null>;
}
