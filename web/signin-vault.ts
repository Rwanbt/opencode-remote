import { join } from "node:path";
import { patch } from "./signin-vault.js";

const out = Bun.argv[2];
const file = join(out, "boot-auth.js");
const source = await Bun.file(file).text();
await Bun.write(file, patch(source));
