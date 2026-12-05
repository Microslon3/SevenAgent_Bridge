// Optional native SQLite state schema creation and additive migrations.
export function createStateSchemaNative({ runNativeCore = null } = {}) {
  return {
    async applyStateSchema({ dbPath }) {
      if (typeof runNativeCore !== "function") return undefined;
      const outcome = await runNativeCore("--state-schema-v1", JSON.stringify({ dbPath }));
      if (!outcome || typeof outcome !== "object" || typeof outcome.ok !== "boolean") return undefined;
      return outcome;
    },
  };
}
