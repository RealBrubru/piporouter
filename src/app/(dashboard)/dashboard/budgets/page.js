import AnthropicEvidenceLink from "../smart-router/AnthropicEvidenceLink";
import Budgets from "./Budgets";
import ProtectedOperations from "./ProtectedOperations";

export const dynamic = "force-dynamic";

export default function BudgetsPage() {
  return process.env.PIPOROUTER_PROTECTED_READ_DIR ? <ProtectedOperations /> : <><AnthropicEvidenceLink /><Budgets /></>;
}
