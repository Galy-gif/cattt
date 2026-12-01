import { Hono } from "../../host/src/entitlements/cloud-kit.ts";
import { ApnsRelayService } from "./apns-relay.ts";
import { CloudControlPlane } from "./control-plane.ts";
import { ManagedModelGateway } from "./managed-gateway.ts";

export { ApnsRelayService, CloudControlPlane, ManagedModelGateway };
export type * from "./types.ts";

export function createCloudServer(options: {
  controlPlane: CloudControlPlane;
  managedGateway?: ManagedModelGateway;
  apnsRelay?: ApnsRelayService;
  apnsRelaySecret?: string;
}): Hono {
  const app = new Hono();
  app.get("/healthz", (c) => c.json({ ok: true, service: "cattt-cloud" }));
  app.route("/", options.controlPlane.app());
  if (options.managedGateway) {
    app.route("/", options.managedGateway.app());
  }
  if (options.apnsRelay && options.apnsRelaySecret) {
    app.route("/", options.apnsRelay.app(options.apnsRelaySecret));
  }
  return app;
}
