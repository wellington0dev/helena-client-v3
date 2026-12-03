import { createHash } from "node:crypto";

export const WORKFLOW_SKILL_CAPABILITY = "workflow_skill_v1";
export const WORKFLOW_SKILL_PROTOCOL_VERSION = 1 as const;
export const SYSTEM_INFO_SKILL_ID = "system.info";
export const SYSTEM_INFO_SKILL_VERSION = "1.0.0";
export const SYSTEM_INFO_PARAMETER_HASH = createHash("sha256")
  .update("{}")
  .digest("hex");

export interface WorkflowSkillExecRequest {
  protocolVersion: 1;
  operationId: string;
  workflowRunId: string;
  workflowNodeRunId: string;
  skillId: "system.info";
  skillVersion: "1.0.0";
  parameterHash: string;
  scope: "system.info.read";
  approval: {
    state: "approved";
    decidedByUserId: string;
    expiresAt: string;
  };
}

export interface SystemInfoResult {
  platform: NodeJS.Platform;
  systemVersion: string;
  architecture: string;
}

export type WorkflowSkillExecResult =
  | {
      ok: true;
      result: {
        operationId: string;
        skillId: "system.info";
        skillVersion: "1.0.0";
        data: SystemInfoResult;
      };
    }
  | {
      ok: false;
      errorCode: "invalid_request" | "approval_invalid" | "unsupported_skill";
    };

export function validateWorkflowSkillExecRequest(
  value: unknown,
  operationIdFromFrame: string,
  now = new Date(),
): value is WorkflowSkillExecRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as Record<string, unknown>;
  if (
    Object.keys(request).sort().join(",") !==
    "approval,operationId,parameterHash,protocolVersion,scope,skillId,skillVersion,workflowNodeRunId,workflowRunId"
  )
    return false;
  if (
    request.protocolVersion !== 1 ||
    request.operationId !== operationIdFromFrame ||
    typeof request.operationId !== "string" ||
    !/^[a-f0-9]{64}$/.test(request.operationId) ||
    typeof request.workflowRunId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(request.workflowRunId) ||
    typeof request.workflowNodeRunId !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(request.workflowNodeRunId) ||
    request.skillId !== SYSTEM_INFO_SKILL_ID ||
    request.skillVersion !== SYSTEM_INFO_SKILL_VERSION ||
    request.parameterHash !== SYSTEM_INFO_PARAMETER_HASH ||
    request.scope !== "system.info.read"
  )
    return false;
  const approval = request.approval;
  if (!approval || typeof approval !== "object" || Array.isArray(approval))
    return false;
  const grant = approval as Record<string, unknown>;
  return (
    Object.keys(grant).sort().join(",") === "decidedByUserId,expiresAt,state" &&
    grant.state === "approved" &&
    typeof grant.decidedByUserId === "string" &&
    grant.decidedByUserId.length > 0 &&
    typeof grant.expiresAt === "string" &&
    Number.isFinite(Date.parse(grant.expiresAt)) &&
    Date.parse(grant.expiresAt) > now.getTime()
  );
}

/** Fixed read-only executor. No shell, dynamic module, or user-selected action is accepted. */
export function executeWorkflowSkill(
  value: unknown,
  frameOperationId: string,
  system: Pick<typeof import("node:os"), "platform" | "release" | "arch">,
  now = new Date(),
): WorkflowSkillExecResult {
  if (!validateWorkflowSkillExecRequest(value, frameOperationId, now)) {
    const approval = (
      value as { approval?: { state?: unknown; expiresAt?: unknown } } | null
    )?.approval;
    const isApprovalProblem =
      approval?.state !== "approved" ||
      typeof approval.expiresAt !== "string" ||
      !Number.isFinite(Date.parse(approval.expiresAt)) ||
      Date.parse(approval.expiresAt) <= now.getTime();
    return {
      ok: false,
      errorCode: isApprovalProblem ? "approval_invalid" : "invalid_request",
    };
  }
  return {
    ok: true,
    result: {
      operationId: frameOperationId,
      skillId: SYSTEM_INFO_SKILL_ID,
      skillVersion: SYSTEM_INFO_SKILL_VERSION,
      data: {
        platform: system.platform(),
        systemVersion: system.release(),
        architecture: system.arch(),
      },
    },
  };
}
