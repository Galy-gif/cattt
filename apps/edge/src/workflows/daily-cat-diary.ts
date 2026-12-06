import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import type { Env, JobParams, GeneratedReport } from "../env";
export class DailyCatDiaryWorkflow extends WorkflowEntrypoint<Env, JobParams> {
  async run({ payload }: WorkflowEvent<JobParams>, step: WorkflowStep) {
    const actor = this.env.HOUSEHOLDS.get(
      this.env.HOUSEHOLDS.idFromString(payload.objectId),
    );
    try {
      // Forward the original RPC result so its disposer reaches the step runtime.
      const report =
        payload.report ??
        (await step.do<GeneratedReport | null>(
          "generate",
          async () =>
            await actor.generateReport(payload.runId, payload.diaryDate),
        ));
      if (!report) throw Error("来源失效");
      await step.do("publish", () =>
        actor.submitWorkflowReport(payload.runId, report),
      );
    } catch (error) {
      await step.do("close", () => actor.finishWorkflowFailure(payload.runId));
      throw error;
    }
  }
}
