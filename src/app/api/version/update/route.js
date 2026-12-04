import { UPDATES_UNAVAILABLE_MESSAGE } from "@/shared/constants/config";

export function POST() {
  return Response.json({ success: false, message: UPDATES_UNAVAILABLE_MESSAGE }, { status: 503 });
}
