import type { DeploymentTier, EntitlementStatus } from "../../host/src/store/schema/entitlements.ts";

export type { DeploymentTier, EntitlementStatus };

export interface ManagedHouseholdQuota {
  householdId: string;
  gatewayToken: string;
  monthlyTokenLimit: number;
  monthlyTokensUsed: number;
  status: EntitlementStatus;
}

export interface CloudHouseholdRecord {
  id: string;
  name: string;
  tier: DeploymentTier;
  status: EntitlementStatus;
  dataDir: string;
  state: "running" | "sleeping";
  port: number | null;
  monthlyTokenLimit: number | null;
  monthlyTokensUsed: number;
  gatewayToken: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ApnsRelayPayload {
  household_id: string;
  device_token: string;
  title: string;
  body: string;
  conversation_id?: string;
  message_id?: string;
  category?: "bridge" | "conflict" | "proactive" | "followup";
}

export interface ApnsRelayResult {
  delivered: boolean;
  provider_id?: string;
  error?: string;
}
