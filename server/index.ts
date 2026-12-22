import { ClaudeAgent } from "./claude.ts";
import { CodexServer } from "./codex.ts";
import { CodexAgent } from "./director.ts";
import { start } from "./app.ts";
import { Roles } from "./roles.ts";
import { studioProbe } from "./studio.ts";

const roles = new Roles();
const codex = new CodexServer();

start({
  roles,
  onStop: () => codex.stop(),
  build: () => {
    const director = new CodexAgent(codex, () => roles.coordinator());
    return { coordinator: director, workers: { codex: director, claude: new ClaudeAgent(studioProbe) } };
  },
});
