import { z } from "zod";

// Contract v1 for projects. Mirrors the frontend's packages/shared copy so both
// agents compile against the same shapes. Any breaking change: bump the version
// in packages/shared/package.json and note it for the frontend agent.

/** The five steps every project moves through, in order. */
export const PROJECT_STEPS = ["discover", "design", "generate", "deploy", "observe"] as const;
export const ProjectStepSchema = z.enum(PROJECT_STEPS);
export type ProjectStep = z.infer<typeof ProjectStepSchema>;

export const ENVIRONMENTS = ["dev", "test", "prod"] as const;
export const EnvironmentNameSchema = z.enum(ENVIRONMENTS);
export type EnvironmentName = z.infer<typeof EnvironmentNameSchema>;

export const EnvironmentStatusSchema = z.enum([
  "not_deployed",
  "healthy",
  "degraded",
  "failed",
  "deploying",
]);
export type EnvironmentStatus = z.infer<typeof EnvironmentStatusSchema>;

export const ProjectSummarySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120),
  currentStep: ProjectStepSchema,
  environments: z.array(
    z.object({
      name: EnvironmentNameSchema,
      status: EnvironmentStatusSchema,
    }),
  ),
  updatedAt: z.string().datetime(),
});
export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;

/** Input for projects.list. Team scope comes from the verified JWT, never from the client. */
export const ProjectListOutputSchema = z.object({
  projects: z.array(ProjectSummarySchema),
});
export type ProjectListOutput = z.infer<typeof ProjectListOutputSchema>;
