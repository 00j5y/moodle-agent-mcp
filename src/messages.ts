/** Every text a user can see. English is the reference; others must match it. */
const en = {
  statusTitle: "Connection status",
  statusDescription:
    "Tells whether a Moodle site is set up. Read-only: changes nothing on Moodle.",
  notConfigured: "Not configured: no Moodle site is set up yet.",
  ready: "moodle-agent-mcp (unofficial): MCP server ready on stdio",
};

export type Messages = typeof en;

const fr: Messages = {
  statusTitle: "État de la connexion",
  statusDescription:
    "Indique si un site Moodle est configuré. Lecture seule : ne change rien sur Moodle.",
  notConfigured: "Non configuré : aucun site Moodle n'est encore réglé.",
  ready: "moodle-agent-mcp (non officiel) : serveur MCP prêt sur stdio",
};

/** English unless French is asked for. */
export function messagesFor(language: string | undefined): Messages {
  return language?.toLowerCase().startsWith("fr") ? fr : en;
}
