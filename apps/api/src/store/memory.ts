import type { FileStore, JobRecord, ProjectRecord, ProjectStore } from "./types.js";

/** In-process store for tests and local runs. Data is lost on restart. */
export function createMemoryProjectStore(): ProjectStore {
  const projects = new Map<string, ProjectRecord>();
  const jobs = new Map<string, JobRecord>();
  const pk = (teamId: string, id: string) => `${teamId}\u0000${id}`;
  return {
    async getProject(teamId, projectId) {
      const r = projects.get(pk(teamId, projectId));
      return r ? structuredClone(r) : null;
    },
    async listProjects(teamId) {
      return [...projects.entries()]
        .filter(([key]) => key.startsWith(`${teamId}\u0000`))
        .map(([, r]) => structuredClone(r))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    async putProject(record) {
      projects.set(pk(record.teamId, record.id), structuredClone(record));
    },
    async getJob(teamId, jobId) {
      const r = jobs.get(pk(teamId, jobId));
      return r ? structuredClone(r) : null;
    },
    async putJob(record) {
      jobs.set(pk(record.teamId, record.id), structuredClone(record));
    },
  };
}

export function createMemoryFileStore(): FileStore {
  const files = new Map<string, string>();
  return {
    async put(key, value) {
      files.set(key, JSON.stringify(value));
    },
    async get(key) {
      const raw = files.get(key);
      return raw === undefined ? null : (JSON.parse(raw) as unknown);
    },
  };
}
