import type { ConnectorRuntime } from "../types.js";

export function createLocalMarkdownConnector(): ConnectorRuntime {
  return {
    backend: "local-files",
    description:
      "Compile a local Markdown directory through the resumable batch compiler.",
    displayName: "Local Markdown",
    id: "local-markdown",
    mode: "personal",
    requiredEnv: [],
    supportsAgenticDiscovery: false,
    ingest: () =>
      Promise.resolve({
        connectorId: "local-markdown",
        message:
          "Local Markdown is compiled by the source ingestion orchestrator.",
        rawFiles: [],
        runId: "not-applicable",
        statePath: "",
        status: "skipped",
        warnings: [],
      }),
  };
}
