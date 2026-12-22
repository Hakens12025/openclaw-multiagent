import { comparablePath } from "../state/state-file-utils.js";

export const MANAGED_GUIDANCE_FILE_NAMES = Object.freeze([
  "IDENTITY.md",
  "AGENTS.md",
  "BUILDING-MAP.md",
  "COLLABORATION-GRAPH.md",
  "DELIVERY.md",
  "PLATFORM-GUIDE.md",
  "HEARTBEAT.md",
]);

const MANAGED_GUIDANCE_FILE_NAME_SET = new Set(MANAGED_GUIDANCE_FILE_NAMES.map(comparablePath));

export function isManagedGuidanceFileName(fileName) {
  return MANAGED_GUIDANCE_FILE_NAME_SET.has(comparablePath(String(fileName || "").trim()));
}
