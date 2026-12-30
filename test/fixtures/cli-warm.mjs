// Loads the CLI module graph (without bin/sfd.mjs) so tests can populate the
// Node compile cache for child invocations while keeping bin coverage intact.
import "../src/client.mjs";
import "../src/project.mjs";
import "../src/paths.mjs";
import "../src/commands.mjs";
import "../src/cli/index.mjs";
import "../src/cli/util.mjs";
import "../src/usage-error.mjs";
import "../src/cli/plugin-direct.mjs";
import "../src/sf-json.mjs";
import "../src/version.mjs";
