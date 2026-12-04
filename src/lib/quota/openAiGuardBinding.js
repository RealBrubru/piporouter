import { randomUUID, timingSafeEqual } from "node:crypto";
import { createQuotaRepository } from "../db/repos/quotaRepo.js";

/** Local administrative declarations and prior verified observations are separate. */
export function readOpenAiGuardBinding(db, { connectionId, model, at, requireIssuance = false }) {
  return (db.readTransaction ?? db.transaction).call(db, () => {
    const row = db.get(`SELECT c.updatedAt, b.organizationId, b.apiKeyId, b.projectId, b.validFrom
      FROM providerConnections c JOIN quotaConnectionBindings b ON b.connectionId=c.id
      JOIN quotaEnforcementConnections p ON p.connectionId=c.id
      WHERE c.id=? AND c.provider='openai' AND c.authType='apikey' AND c.isActive=1 AND p.mode='quota_guard'
      AND b.validFrom<=? AND (b.validTo IS NULL OR b.validTo>?)`, [connectionId, at, at]);
    if (!row) return { status: "unknown" };
    const { organizationId, apiKeyId, validFrom } = row;
    const { groupId } = createQuotaRepository(db).classifyModel(organizationId, model);
    const configured = { status: "configured", groupId: groupId ?? null };
    const updatedAt = Date.parse(row.updatedAt);
    if (!groupId || !Number.isSafeInteger(updatedAt) || updatedAt > at) return configured;
    const issued = db.get("SELECT value FROM kv WHERE scope='quotaGuardOpenAiIssuance' AND key=?", [connectionId]);
    if (issued) {
      const proof = JSON.parse(issued.value);
      if (proof.organizationId !== organizationId || proof.apiKeyId !== apiKeyId || proof.projectId !== row.projectId ||
          proof.validFrom !== validFrom || proof.updatedAt !== row.updatedAt || proof.confirmedAt > at ||
          (proof.expiresAt !== null && proof.expiresAt <= at)) return configured;
      return { status: "confirmed", groupId, validUntil: proof.expiresAt,
        binding: { organizationId, apiKeyId, validFrom, credentialVersionId: proof.credentialVersionId, evidenceId: proof.evidenceId } };
    }
    if (requireIssuance) return configured;
    // This captures an earlier trusted attestation in the persistent dispatch
    // journal. Temporal associations or administrative totals alone prove none.
    const observed = db.get(`SELECT e.details FROM inferenceAttempts a
      JOIN inferenceAttemptEvents e ON e.attemptId=a.id
      JOIN quotaEnforcementDecisions d ON d.attemptId=a.id
      WHERE a.connectionId=? AND a.organizationId=? AND a.dispatchAt>=? AND e.recordedAt<=?
      AND e.kind='dispatch' AND json_extract(e.details,'$.binding.status')='confirmed'
      AND d.organizationId=? AND d.groupId=?
      AND json_extract(d.submission,'$.model')=?
      AND json_extract(d.submission,'$.binding.apiKeyId')=?
      AND json_extract(d.submission,'$.binding.validFrom')=?
      ORDER BY e.sequence DESC LIMIT 1`, [connectionId, organizationId, Math.max(validFrom, updatedAt), at,
      organizationId, groupId, model, apiKeyId, validFrom]);
    if (!observed) return configured;
    const { credentialVersionId, evidenceId } = JSON.parse(observed.details).binding;
    return { status: "confirmed", groupId,
      binding: { organizationId, apiKeyId, validFrom, credentialVersionId, evidenceId } };
  });
}

/** Import the exact key pair from the administrator's locally verified issuance response. */
export function recordOpenAiGuardIssuance(db, { connectionId, projectId, apiKey, at = Date.now() }) {
  const reject = () => { throw new Error("openai_issuance_evidence_invalid"); };
  if (apiKey?.object !== "organization.project.service_account.api_key" ||
      typeof apiKey.value !== "string" || !apiKey.value || !Number.isSafeInteger(apiKey.created_at) ||
      apiKey.created_at < 0 || apiKey.created_at > Math.floor(at / 1000)) reject();
  const expiresAt = apiKey.expires_at == null ? null : apiKey.expires_at * 1000;
  if (expiresAt !== null && (!Number.isSafeInteger(apiKey.expires_at) || !Number.isSafeInteger(expiresAt) || expiresAt <= at)) reject();
  db.transaction(() => {
    const row = db.get(`SELECT c.data,c.updatedAt,b.organizationId,b.apiKeyId,b.projectId,b.validFrom
      FROM providerConnections c JOIN quotaConnectionBindings b ON b.connectionId=c.id
      JOIN quotaEnforcementConnections p ON p.connectionId=c.id AND p.mode='quota_guard'
      WHERE c.id=? AND c.provider='openai' AND c.authType='apikey' AND c.isActive=1
        AND b.validFrom<=? AND (b.validTo IS NULL OR b.validTo>?)`, [connectionId, at, at]);
    if (!row || row.apiKeyId !== apiKey.id || !projectId || row.projectId !== projectId) reject();
    const stored = Buffer.from(JSON.parse(row.data).apiKey ?? "");
    const issued = Buffer.from(apiKey.value);
    if (stored.length !== issued.length || !timingSafeEqual(stored, issued)) reject();
    // The evidence contains no key material. A durable, isolated protected
    // connection cannot have its key replaced through generic writers.
    const { organizationId, apiKeyId, validFrom, updatedAt } = row;
    db.run("INSERT INTO kv(scope,key,value) VALUES ('quotaGuardOpenAiIssuance',?,?)",
      [connectionId, JSON.stringify({ organizationId, apiKeyId, projectId, validFrom, updatedAt, expiresAt,
        confirmedAt: at, credentialVersionId: randomUUID(), evidenceId: randomUUID() })]);
  });
}
