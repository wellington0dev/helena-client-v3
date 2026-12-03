import assert from "node:assert/strict";
import { test } from "node:test";
import {
  executeWorkflowSkill,
  SYSTEM_INFO_PARAMETER_HASH,
  type WorkflowSkillExecRequest,
} from "./workflow-skill-protocol.ts";

const operationId = "a".repeat(64);
function request(): WorkflowSkillExecRequest {
  return {
    protocolVersion: 1,
    operationId,
    workflowRunId: "run_123",
    workflowNodeRunId: "node_123",
    skillId: "system.info",
    skillVersion: "1.0.0",
    parameterHash: SYSTEM_INFO_PARAMETER_HASH,
    scope: "system.info.read",
    approval: {
      state: "approved",
      decidedByUserId: "owner-1",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    },
  };
}

test("workflow skill v1 executes only approved system.info and returns deterministic typed data", () => {
  const result = executeWorkflowSkill(request(), operationId, {
    platform: () => "linux",
    release: () => "6.0-lab",
    arch: () => "x64",
  });
  assert.deepEqual(result, {
    ok: true,
    result: {
      operationId,
      skillId: "system.info",
      skillVersion: "1.0.0",
      data: {
        platform: "linux",
        systemVersion: "6.0-lab",
        architecture: "x64",
      },
    },
  });
});

test("workflow skill rejects absent/expired approval, payload tampering, and operation substitution", () => {
  const pending = request();
  pending.approval.state = "pending" as "approved";
  const os = {
    platform: () => "linux" as NodeJS.Platform,
    release: () => "test",
    arch: () => "x64" as NodeJS.Architecture,
  };
  assert.deepEqual(executeWorkflowSkill(pending, operationId, os), {
    ok: false,
    errorCode: "approval_invalid",
  });

  const expired = request();
  expired.approval.expiresAt = new Date(Date.now() - 1).toISOString();
  assert.deepEqual(executeWorkflowSkill(expired, operationId, os), {
    ok: false,
    errorCode: "approval_invalid",
  });

  const changed = request();
  changed.parameterHash = "f".repeat(64);
  assert.deepEqual(executeWorkflowSkill(changed, operationId, os), {
    ok: false,
    errorCode: "invalid_request",
  });
  assert.deepEqual(executeWorkflowSkill(request(), "b".repeat(64), os), {
    ok: false,
    errorCode: "invalid_request",
  });
});
