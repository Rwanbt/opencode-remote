import { join } from "node:path";
const out = Bun.argv[2];
const file = join(out, "boot.js");
let source = await Bun.file(file).text();
function replaceOnce(marker: string, value: string) {
  if (source.split(marker).length !== 2) throw new Error(`Unexpected Rune boot code: ${marker}`);
  source = source.replace(marker, value);
}
// Wait for the authenticated origin before making remote plugin requests.
replaceOnce("const optimistic = canOptimisticBoot(canonical, { keptSync });", "const optimistic = false;");
const marker = "    if (!isPlayground) auth.setActiveSession(server, startPassword);";
replaceOnce(marker, `    if (!isPlayground && startAction === 'startVerifiedApp') {
      const current = () => seq === bootSeq && bootPhase.kind === 'readyVerified'
        && bootPhase.server === serverKey(server) && bootPhase.authHeader === authOf(startPassword);
      await prepare(serverKey(server), authOf(startPassword), readBoundedBody, current);
      if (seq !== bootSeq || bootPhase.kind !== 'readyVerified') { abortPendingBoot(); return; }
    } else if (!isPlayground && startAction === 'startUnverifiedApp') {
      const current = () => seq === bootSeq && bootPhase.kind === 'readyUnverified';
      await prepareSavedExtensions(serverKey(server), readBoundedBody, current);
      if (!current()) { abortPendingBoot(); return; }
    }
${marker}`);
const imports = `import {prepare, prepareSavedExtensions} from './remote-ui.js';
import {readBoundedBody} from './boot-pairing.js';
`;
await Bun.write(join(out, "remote-ui.js"), Bun.file(join(import.meta.dir, "remote-ui.js")));
// Top-level await: the renderer is settled before any of boot.js runs.
const renderer = "import {chooseRenderer} from './renderer.js';\nawait chooseRenderer();\n";
await Bun.write(join(out, "renderer.js"), Bun.file(join(import.meta.dir, "renderer.js")));
await Bun.write(join(out, "single-window.js"), Bun.file(join(import.meta.dir, "single-window.js")));
const singleWindow = "import './single-window.js';\n";
await Bun.write(file, imports + singleWindow + renderer + source);
