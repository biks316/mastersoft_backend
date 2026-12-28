import type { DesignRecord, DesignVersion } from "@architect/shared";
import { assertKeySafe, DesignConflictError, type FileStore, type JobRecord, type ProjectRecord, type ProjectStore } from "./types.js";

/** In-process store for tests and local runs. Data is lost on restart. */
export function createMemoryProjectStore(): ProjectStore {
  const projects = new Map<string, ProjectRecord>();
  const jobs = new Map<string, JobRecord>();
  const designs = new Map<string, DesignRecord>();
  const versions = new Map<string, DesignVersion>();
  const pk = (teamId: string, id: string) => `${teamId}\u0000${id}`;
  const versionKey = (teamId: string, projectId: string, version: number) => `${pk(teamId, projectId)}\u0000${version}`;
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
    async getDesign(teamId, projectId) {
      const r = designs.get(pk(teamId, projectId));
      return r ? structuredClone(r) : null;
    },
    async putDesign(teamId, record, expectedRev) {
      assertKeySafe(record.projectId);
      const key = pk(teamId, record.projectId);
      const stored = designs.get(key)?.rev ?? 0;
      if (stored !== expectedRev) throw new DesignConflictError();
      designs.set(key, structuredClone(record));
    },
    async putDesignVersion(teamId, projectId, version) {
      assertKeySafe(projectId);
      const key = versionKey(teamId, projectId, version.version);
      if (versions.has(key)) throw new DesignConflictError(`Design version ${version.version} already exists.`);
      versions.set(key, structuredClone(version));
    },
    async getDesignVersion(teamId, projectId, version) {
      const r = versions.get(versionKey(teamId, projectId, version));
      return r ? structuredClone(r) : null;
    },
    async listDesignVersions(teamId, projectId) {
      const prefix = `${pk(teamId, projectId)}\u0000`;
      return [...versions.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([, r]) => structuredClone(r))
        .sort((a, b) => a.version - b.version);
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
